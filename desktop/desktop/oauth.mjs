// Sign-in for remote MCP servers that use OAuth, following the MCP authorization rules:
// find the server's authorization server (RFC 9728, RFC 8414, OpenID discovery), register
// Botkins with it when it allows that (RFC 7591), send the person to their browser with PKCE,
// receive the answer on this computer (a loopback address), and keep the tokens in the vault.
// A model provider asks for a token through `token()`, which also renews it without the person.
//
// Nothing here is specific to one model provider. The app's page never sees a token: it asks to
// sign in or out and reads `status()`.
import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { createServer } from "node:http";
import { approvedClient } from "./oauth-clients.mjs";

/** Where the browser hands the sign-in back. A fixed port, so it can be registered by hand too. */
export const REDIRECT_PORT = 47823;
const redirectUri = (port) => "http://127.0.0.1:" + port + "/callback";
/** The port in a return address that Botkins made (`redirectUri`), or 0 for any other address. */
const keptPort = (address) => {
  const port = Number(/^http:\/\/127\.0\.0\.1:(\d{1,5})\/callback$/.exec(String(address))?.[1]);
  return port > 0 && port < 65536 && redirectUri(port) === address ? port : 0;
};
const TIMEOUT = 15000;
const SIGN_IN_TIMEOUT = 5 * 60 * 1000;
const EARLY = 60 * 1000; // a token this close to its end is renewed first

/** What a sign-in says when a sign-in to a tool that cannot use another port ended it to take its port. */
export const ENDED_FOR_PORT = "This sign-in was ended: a sign-in to another tool needed its port. Start it again.";
const PORT_FREE_MS = 5000; // how long a sign-in waits for the port of one that it ended

const MAX_ANSWER = 1_000_000; // bytes read from any one answer of a sign-in server

const b64 = (buffer) => buffer.toString("base64url");
/**
 * How far inside the person's network a host is: 2 this computer, 1 the local network (private
 * and link-local addresses, names without a dot, .local and .internal), 0 anywhere else. Only
 * what the address itself says is used; names are not looked up.
 */
export function zone(hostname) {
  const host = String(hostname).replace(/^\[|\]$/g, "").toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host === "::1" || /^127\./.test(host)) return 2;
  if (
    /^10\./.test(host) ||
    /^192\.168\./.test(host) ||
    /^172\.(1[6-9]|2\d|3[01])\./.test(host) ||
    /^169\.254\./.test(host) ||
    /^0\./.test(host) ||
    /^f[cd][0-9a-f]{2}:/.test(host) ||
    /^fe80:/.test(host) ||
    host.endsWith(".local") ||
    host.endsWith(".internal") ||
    // A name without a dot ("intranet") is a machine on the local network. An IPv6 address has colons instead.
    (!host.includes(".") && !host.includes(":"))
  )
    return 1;
  return 0;
}
/**
 * An address Botkins may contact during a sign-in. It carries tokens, so it is https (plain
 * http only on this computer, for a server that is itself on this computer). A server never
 * sends Botkins further inside the network than the server is itself (`limit` is its zone).
 */
function endpoint(value, what, limit) {
  let url;
  try {
    url = new URL(String(value));
  } catch {
    throw new Error("The server gave an invalid " + what + ".");
  }
  const where = zone(url.hostname);
  if (url.protocol !== "https:" && !(url.protocol === "http:" && where === 2 && limit === 2))
    throw new Error("The " + what + " isn't a secure (https) address, so Botkins won't send a sign-in there.");
  if (where > limit) throw new Error("The " + what + " points inside your own network or computer, which this server isn't allowed to ask for.");
  if (url.username || url.password) throw new Error("The server gave an invalid " + what + ".");
  return url.href;
}
/** A response's text, up to a limit: a sign-in server never needs to say more. */
async function capped(response) {
  const reader = response.body?.getReader?.();
  if (!reader) return (await response.text()).slice(0, MAX_ANSWER);
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_ANSWER) {
      await reader.cancel().catch(() => {});
      throw new Error("The sign-in server's answer was too large.");
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks).toString("utf8");
}
/** An error with a code, for a caller that tells one refusal from another (a terminal host). */
const coded = (message, code) => Object.assign(new Error(message), { code });
/**
 * The account that the sign-in server says the person signed in as: the `email` claim of the
 * `id_token` of the token answer (a JWT), trimmed and cut to 120 characters. No other claim is used:
 * a name or a user name is chosen by the person who owns the account, so it can say anything,
 * even the name of somebody else. The payload is read and not verified: it is the server's own word,
 * shown as that. Nothing is asked of any server for it, and the id token is never kept. Null when the
 * answer has no email.
 */
export function accountOf(reply) {
  const token = reply?.id_token;
  if (typeof token !== "string" || token.length > 20_000) return null;
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  try {
    const claims = JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8"));
    const email = claims?.email;
    if (typeof email === "string" && email.trim()) return email.trim().slice(0, 120);
  } catch {}
  return null;
}
const sameAddress = (a, b) => String(a).replace(/\/+$/, "") === String(b).replace(/\/+$/, "");

// Microsoft Entra ID. Its shared sign-in addresses (/common, /organizations, /consumers) serve one
// description for every organization, so the issuer it names is a template ("{tenantid}"), not the
// address it was fetched from. That is accepted here and nowhere else: on Microsoft's own sign-in hosts,
// for those three paths, with the sign-in page and token address under the very path that was asked.
const ENTRA_HOSTS = new Set(["login.microsoftonline.com", "login.microsoftonline.us", "login.partner.microsoftonline.cn"]);
const ENTRA_SHARED = /^\/(common|organizations|consumers)\/v2\.0$/;
const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** The shared Entra path ("organizations") of a sign-in server address, or null when it isn't one. */
function entraShared(issuer) {
  if (issuer.protocol !== "https:" || !ENTRA_HOSTS.has(issuer.hostname) || issuer.port) return null;
  return ENTRA_SHARED.exec(issuer.pathname.replace(/\/+$/, ""))?.[1] ?? null;
}
/**
 * Whether `doc` is Entra's own description of the shared sign-in address `issuer` (a URL): its issuer is
 * the template on the same host, and it signs in and hands out tokens under the shared path that was asked.
 */
export function entraDescribes(doc, issuer) {
  const tenant = entraShared(issuer);
  if (!tenant || !doc || typeof doc !== "object") return false;
  const base = issuer.origin + "/" + tenant + "/oauth2/v2.0/";
  return doc.issuer === issuer.origin + "/{tenantid}/v2.0" && doc.authorization_endpoint === base + "authorize" && doc.token_endpoint === base + "token";
}
/** Whether `named` is an organization's own Entra issuer on the host of the shared `issuer` ("…/<tenant id>/v2.0"). */
const entraTenantIssuer = (named, issuer) => {
  const match = /^(https:\/\/[^/]+)\/([^/]+)\/v2\.0\/?$/.exec(String(named ?? ""));
  return !!match && match[1] === new URL(issuer).origin && GUID.test(match[2]);
};
/**
 * Checks an Entra `id_token` when the token answer has one: it must name a real organization (`tid`, a GUID)
 * and be issued by that organization on the host that was asked. The payload is read, not verified, as in accountOf.
 */
function checkEntraIdToken(reply, issuer) {
  const token = reply?.id_token;
  if (typeof token !== "string") return;
  let claims = null;
  try {
    claims = JSON.parse(Buffer.from(token.split(".")[1] ?? "", "base64url").toString("utf8"));
  } catch {}
  const tid = claims?.tid;
  if (typeof tid !== "string" || !GUID.test(tid) || claims.iss !== new URL(issuer).origin + "/" + tid + "/v2.0")
    throw new Error("Microsoft's answer didn't name a real organization for this account. The sign-in is over. Start it again.");
}
/**
 * A plain sentence for a refusal from Microsoft's sign-in, which names its reason with an AADSTS number.
 * The number stays in the sentence so an administrator can look it up. Null when there is no number.
 */
export function entraReason(text, name) {
  const code = /AADSTS(\d+)/.exec(String(text ?? ""))?.[1];
  if (!code) return null;
  const tag = " (AADSTS" + code + ")";
  const reasons = {
    50011: "Microsoft won't send this sign-in back to Botkins: the Microsoft app that " + name + " uses doesn't list Botkins' return address",
    65001: "Your organization hasn't agreed to let this app use " + name + " for your account yet. An administrator can grant consent, or you can when your organization allows it",
    65004: "You declined the permissions " + name + " asked for, so the sign-in stopped",
    90094: "An administrator of your organization has to approve " + name + " before you can sign in",
    90095: "An administrator of your organization has to approve " + name + " before you can sign in",
    50105: "Your account isn't assigned to " + name + " in your organization. Ask an administrator to add you",
    53003: "Your organization's access policies blocked this sign-in",
    50020: "This account can't sign in to " + name + ". Use a work or school account of an organization that uses it",
    700016: "The Microsoft app that " + name + " uses isn't available in your organization",
    7000218: "The Microsoft app that " + name + " uses doesn't allow sign-in with a code. Enter a client ID of an app registration that allows public client flows",
  };
  const first = String(text).replace(/^.*?AADSTS\d+:\s*/s, "").split(/(?<=\.)\s|\r?\n|Trace ID:/)[0].trim().slice(0, 200);
  return (reasons[code] ?? "Microsoft refused the sign-in to " + name + (first ? ": " + first.replace(/\.$/, "") : "")) + tag + ".";
}
/** The value of one parameter in a WWW-Authenticate header. */
export function challengeParam(header, name) {
  const match = new RegExp("(?:^|[\\s,])" + name + '\\s*=\\s*(?:"([^"]*)"|([^\\s,]+))', "i").exec(header ?? "");
  return match ? (match[1] ?? match[2]) : undefined;
}
const escapeHtml = (text) => String(text).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const page = (title, body) =>
  "<!doctype html><meta charset=utf-8><title>" + escapeHtml(title) + "</title>" +
  "<body style=\"font:16px system-ui;margin:15vh auto;max-width:28rem;text-align:center;color:#1a1420\">" +
  "<h1 style=\"font-size:1.4rem\">" + escapeHtml(title) + "</h1><p>" + escapeHtml(body) + "</p></body>";

/**
 * The word in front of a token in the Authorization header. Sign-in servers name it in any case
 * ("bearer", "Bearer", "BEARER"), and the rules say case doesn't matter, but some MCP servers only
 * take "Bearer" exactly: Composio answers "no Authorization: Bearer header" to "bearer". So a
 * bearer token is always sent as "Bearer"; any other kind is left as the server named it.
 */
export const scheme = (type) => (typeof type !== "string" || !type.trim() || /^bearer$/i.test(type.trim()) ? "Bearer" : type.trim());

/** Entra renews a sign-in only when `offline_access` was asked for, so it is added to Entra's scopes. */
const entraScope = (scope, entra) => (entra && scope && !scope.split(/\s+/).includes("offline_access") ? scope + " offline_access" : scope);
/** Hosts of the page where a person types Microsoft's sign-in code. */
const DEVICE_PAGE = /(^|\.)(microsoft\.com|microsoftonline\.com|microsoftonline\.us|microsoftonline\.cn|chinacloudapi\.cn)$/;
const DEVICE_GRANT = "urn:ietf:params:oauth:grant-type:device_code";

export class McpOAuth {
  /**
   * @param options.vault   The credential vault (desktop/vault.mjs).
   * @param options.open    (url) → opens the person's browser.
   * @param options.fetch   fetch to use (the app passes one that follows the system's proxy settings).
   * @param options.changed () → called when a server's sign-in state changes.
   */
  constructor({ vault, open, fetch: fetcher = globalThis.fetch, changed = () => {}, port = REDIRECT_PORT, clientName = "Botkins" }) {
    Object.assign(this, { vault, open, fetch: fetcher, changed, port, clientName });
    this.flows = new Map(); // server id → { cancel }
    this.renewals = new Map(); // server id → promise
  }
  entry(server) {
    return "mcp-oauth-" + server.id;
  }
  read(server) {
    const text = this.vault.get(this.entry(server));
    if (!text) return null;
    try {
      return JSON.parse(text);
    } catch {
      return null;
    }
  }
  write(server, data) {
    this.vault.put(JSON.stringify(data), { label: server.name + " sign-in", kind: "oauth", owner: server.vaultOwner ?? "mcp:" + server.id }, this.entry(server));
  }
  /**
   * What the app's page shows about a server's sign-in. Every visible window flush asks this for each
   * OAuth server, so the public fields are kept per server for one vault generation (the same vault,
   * revision and lock state) and the vault is read again only after it changes. Only those fields are
   * kept: never a token, the saved record or an error. `signingIn` is read live every time.
   */
  status(server) {
    return { ...this.shown(server), signingIn: this.flows.has(server.id) };
  }
  shown(server) {
    const { vault } = this;
    const revision = vault?.revision;
    // A vault without a counter can't say when it changed: it is read every time.
    if (!Number.isSafeInteger(revision)) return this.display(server);
    const locked = vault.locked === true;
    const gen = this.generation;
    if (!gen || gen.vault !== vault || gen.revision !== revision || gen.locked !== locked)
      this.generation = { vault, revision, locked, views: new Map() };
    const views = this.generation.views;
    let view = views.get(server.id);
    if (!view) views.set(server.id, (view = this.display(server)));
    return view;
  }
  display(server) {
    const saved = this.read(server);
    return {
      signedIn: !!saved?.accessToken && !saved.needsSignIn,
      ...(saved?.needsSignIn && { needsSignIn: true }),
      ...(saved?.expiresAt && { expiresAt: saved.expiresAt }),
      ...(saved?.scope && { scope: saved.scope }),
      ...(saved?.issuer && { issuer: saved.issuer }),
      canRenew: !!saved?.refreshToken,
    };
  }
  /**
   * One request to a sign-in address, answered as JSON. A redirect is followed only for a GET, at
   * most three times, and each new address is held to the same rules; a POST is never redirected,
   * so a code or a secret can't be passed on to another address.
   */
  async json(url, init, { limit, what = "sign-in address" } = {}) {
    let target = url;
    for (let hop = 0; ; hop++) {
      const response = await this.fetch(target, { ...init, redirect: "manual", signal: AbortSignal.timeout(TIMEOUT) });
      const next = response.status >= 300 && response.status < 400 ? response.headers.get("location") : null;
      if (next && (!init?.method || init.method === "GET") && hop < 3 && limit !== undefined) {
        await response.body?.cancel?.().catch(() => {});
        target = endpoint(new URL(next, target).href, what, limit);
        continue;
      }
      const text = await capped(response);
      let body = null;
      try {
        body = text ? JSON.parse(text) : null;
      } catch {}
      return { ok: response.ok, status: response.status, body, text, headers: response.headers };
    }
  }
  /**
   * Finds the authorization server for an MCP server: { issuer, meta, scope, resource }.
   * What the server says about its sign-in is checked before it is believed: its description must
   * be about this server, the sign-in server's own description must name the address it was
   * fetched from, and the page the person signs in on must be on that sign-in server.
   */
  async discover(server, hint = {}) {
    const url = new URL(server.url);
    const limit = zone(url.hostname);
    if (url.protocol !== "https:" && limit !== 2) throw new Error("Sign-in needs a secure (https) server address.");
    const own = url.origin + url.pathname.replace(/\/+$/, "");
    let metadataUrl = hint.resourceMetadataUrl;
    let scope = hint.scope;
    // The Microsoft app that a server behind Entra names in its challenge, for a sign-in server that doesn't register apps.
    let challengeClient;
    if (!metadataUrl) {
      // An unauthenticated request makes the server say where its sign-in lives.
      try {
        const probe = await this.fetch(server.url, {
          method: "POST",
          redirect: "manual",
          headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: this.clientName, version: "1" } },
          }),
          signal: AbortSignal.timeout(TIMEOUT),
        });
        const challenge = probe.headers.get("www-authenticate");
        metadataUrl = challengeParam(challenge, "resource_metadata");
        scope ??= challengeParam(challenge, "scope");
        challengeClient = challengeParam(challenge, "client_id");
        await probe.body?.cancel?.().catch(() => {});
      } catch {
        // The well-known addresses below are tried next.
      }
    }
    const path = url.pathname.replace(/\/+$/, "");
    const places = [
      ...(metadataUrl ? [metadataUrl] : []),
      ...(path ? [url.origin + "/.well-known/oauth-protected-resource" + path] : []),
      url.origin + "/.well-known/oauth-protected-resource",
    ];
    /** The description is about this server: the same site, and this server's path or a parent of it (RFC 9728). */
    const aboutThis = (value) => {
      try {
        const named = new URL(String(value));
        const base = named.pathname.replace(/\/+$/, "");
        return named.origin === url.origin && (path === base || path.startsWith(base + "/") || base === "");
      } catch {
        return false;
      }
    };
    let resource = null;
    for (const place of places) {
      try {
        const found = await this.json(endpoint(place, "sign-in information address", limit), undefined, { limit });
        if (found.ok && Array.isArray(found.body?.authorization_servers) && found.body.authorization_servers.length && aboutThis(found.body.resource)) {
          resource = found.body;
          break;
        }
      } catch {}
    }
    const issuer = new URL(endpoint(resource?.authorization_servers?.[0] ?? url.origin, "sign-in server address", limit));
    const issuerPath = issuer.pathname.replace(/\/+$/, "");
    const tries = issuerPath
      ? [
          issuer.origin + "/.well-known/oauth-authorization-server" + issuerPath,
          issuer.origin + "/.well-known/openid-configuration" + issuerPath,
          issuer.origin + issuerPath + "/.well-known/openid-configuration",
        ]
      : [issuer.origin + "/.well-known/oauth-authorization-server", issuer.origin + "/.well-known/openid-configuration"];
    let meta = null;
    let entra = false;
    for (const place of tries) {
      try {
        const found = await this.json(place, undefined, { limit });
        // The description must be the sign-in server's own (RFC 8414): it names the address it was asked at.
        // Entra's shared addresses name a template instead, which is accepted only as entraDescribes says.
        if (!found.ok || !found.body?.authorization_endpoint || !found.body?.token_endpoint) continue;
        if (sameAddress(found.body.issuer, issuer.href)) {
          meta = found.body;
          break;
        }
        if (entraDescribes(found.body, issuer)) {
          // From here on the sign-in server is the address that was asked, not the template.
          meta = { ...found.body, issuer: issuer.href.replace(/\/+$/, "") };
          entra = true;
          break;
        }
      } catch {}
    }
    // Servers from before these discovery rules keep their sign-in at fixed paths on the same host.
    if (!meta && !resource)
      meta = {
        issuer: url.origin,
        authorization_endpoint: url.origin + "/authorize",
        token_endpoint: url.origin + "/token",
        registration_endpoint: url.origin + "/register",
      };
    if (!meta) throw new Error("Botkins couldn't find how to sign in to " + server.name + ". Its sign-in information is missing or doesn't match its address.");
    const methods = meta.code_challenge_methods_supported;
    if (Array.isArray(methods) && !methods.includes("S256"))
      throw new Error(server.name + " doesn't support the secure sign-in Botkins uses (PKCE with S256).");
    const authorization = endpoint(meta.authorization_endpoint, "sign-in page address", limit);
    // The person signs in on the sign-in server itself. A description can't borrow another service's sign-in page.
    if (new URL(authorization).origin !== new URL(String(meta.issuer)).origin)
      throw new Error(server.name + "'s sign-in page is on a different site than its sign-in server, which Botkins doesn't accept.");
    return {
      issuer: String(meta.issuer).replace(/\/+$/, ""),
      meta: {
        ...meta,
        authorization_endpoint: authorization,
        token_endpoint: endpoint(meta.token_endpoint, "token address", limit),
        ...(meta.registration_endpoint && { registration_endpoint: endpoint(meta.registration_endpoint, "registration address", limit) }),
        ...(meta.revocation_endpoint && { revocation_endpoint: String(meta.revocation_endpoint) }),
      },
      limit,
      scope: entraScope(scope ?? (Array.isArray(resource?.scopes_supported) ? resource.scopes_supported.join(" ") : undefined), entra),
      // The token is asked for this server and no other (RFC 8707). Anything after "?" stays out of it.
      resource: aboutThis(resource?.resource) ? String(resource.resource) : own,
      ...(entra && {
        entra: true,
        // Entra v2 names the server by its scope; `resource` is a v1 word that some of its flows refuse.
        sendResource: false,
        ...(typeof challengeClient === "string" && GUID.test(challengeClient) && { challengeClient }),
      }),
    };
  }
  /**
   * Listens on this computer for the browser's answer. Resolves { port, wait(state), take(address,
   * redirect), cancel, close }. `take` is for a browser on another device (a terminal host): the
   * person pastes the address the browser was sent back to, and it is judged by the same rules.
   */
  listen(port, callback, timeout = SIGN_IN_TIMEOUT) {
    return new Promise((resolve, reject) => {
      let settle;
      let answered = false;
      const answer = new Promise((done, fail) =>
        (settle = {
          done: (value) => ((answered = true), done(value)),
          fail: (error) => ((answered = true), fail(error)),
        }),
      );
      answer.catch(() => {});
      let expected = null;
      /** The mark of the answer is compared in constant time: a different length, or none, is not it. */
      const marked = (state) => {
        if (!expected || typeof state !== "string") return false;
        const given = Buffer.from(state);
        const wanted = Buffer.from(expected);
        return given.length === wanted.length && timingSafeEqual(given, wanted);
      };
      /**
       * What an answer's values mean, for one the browser brought here and for one the person
       * pasted: `done` or `fail` ends the sign-in, anything else is turned away and the sign-in
       * stays open. `said` is the refusal for a terminal.
       */
      const judge = (params) => {
        if (!marked(params.get("state")))
          return { status: 400, title: "Sign-in didn't match", body: "This answer doesn't belong to the sign-in Botkins started. Start again from Botkins.", said: "That address is not the answer to this sign-in. Open the page this sign-in gave you, sign in there, and copy the address the browser goes to then." };
        if (params.get("error"))
          return {
            status: 200,
            title: "Sign-in wasn't completed",
            body: "You can close this tab and return to Botkins.",
            fail: new Error(params.get("error") === "access_denied" ? "Sign-in was cancelled." : "Sign-in failed: " + (params.get("error_description") || params.get("error")).slice(0, 300)),
          };
        if (!params.get("code")) return { status: 400, title: "Sign-in didn't finish", body: "The answer had no code. Start again from Botkins.", said: "That address has no code in it. Copy the whole address, to its end." };
        return { status: 200, title: "Signed in", body: "You can close this tab and return to Botkins.", done: { code: params.get("code"), iss: params.get("iss") } };
      };
      const server = createServer((request, response) => {
        const html = (status, title, body) => {
          response.writeHead(status, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'" });
          response.end(page(title, body));
        };
        // Any page in the person's browser can reach this address, so nothing it sends may throw.
        let url;
        try {
          url = new URL(request.url, "http://127.0.0.1");
        } catch {
          return html(400, "Not found", "This address only finishes a Botkins sign-in.");
        }
        const host = String(request.headers.host ?? "");
        if (callback ? host !== callback.host : !/^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(host)) return html(400, "Not found", "This address only finishes a Botkins sign-in.");
        if (request.method !== "GET" || url.pathname !== (callback?.pathname ?? "/callback")) return html(404, "Not found", "This address only finishes a Botkins sign-in.");
        const verdict = judge(url.searchParams);
        html(verdict.status, verdict.title, verdict.body);
        if (verdict.fail) settle.fail(verdict.fail);
        if (verdict.done) settle.done(verdict.done);
      });
      server.once("error", reject);
      server.on("clientError", (_error, socket) => socket.destroy());
      server.listen(port, callback?.hostname === "[::1]" ? "::1" : "127.0.0.1", () => {
        const timer = setTimeout(() => settle.fail(new Error("Sign-in timed out. Try again.")), timeout);
        resolve({
          port: server.address().port,
          wait: (state) => {
            expected = state;
            return answer;
          },
          take: (address, redirect) => {
            // The first answer ends the sign-in. A second one is not "taken": it would say yes and do nothing.
            if (answered) throw coded("This sign-in has its answer already.", "ANSWERED");
            const text = String(address ?? "").trim();
            let url = null;
            if (text.length <= 8000)
              try {
                url = new URL(text);
              } catch {}
            if (!url) throw new Error("That is not a web address. Copy the whole address from the browser's address bar.");
            // Only the address this sign-in told the server to send the browser back to: the same place, to the letter.
            // (The scheme and host are compared too: an app's own address, "botkins://…", has no origin.)
            const back = new URL(redirect);
            if (url.protocol !== back.protocol || url.host !== back.host || url.origin !== back.origin || url.pathname !== back.pathname) throw new Error("That is not the address this sign-in sends the browser back to. That address starts with " + redirect + ".");
            const verdict = judge(url.searchParams);
            if (verdict.fail) return void settle.fail(verdict.fail);
            if (!verdict.done) throw new Error(verdict.said);
            settle.done(verdict.done);
          },
          cancel: () => settle.fail(new Error("Sign-in was cancelled.")),
          close: () => {
            clearTimeout(timer);
            server.close();
            server.closeAllConnections?.();
          },
        });
      });
    });
  }
  /** POSTs to a token endpoint as the given client. */
  async tokenRequest(meta, client, fields) {
    const body = new URLSearchParams(fields);
    const headers = { "content-type": "application/x-www-form-urlencoded", accept: "application/json" };
    const methods = meta.token_endpoint_auth_methods_supported;
    if (client.clientSecret && (!Array.isArray(methods) || methods.includes("client_secret_basic")))
      headers.authorization = "Basic " + Buffer.from(encodeURIComponent(client.clientId) + ":" + encodeURIComponent(client.clientSecret)).toString("base64");
    else {
      body.set("client_id", client.clientId);
      if (client.clientSecret) body.set("client_secret", client.clientSecret);
    }
    const reply = await this.json(meta.token_endpoint, { method: "POST", headers, body: body.toString() });
    if (!reply.ok || !reply.body?.access_token) {
      const error = new Error(reply.body?.error_description || reply.body?.error || "The sign-in server answered " + reply.status + ".");
      error.code = reply.body?.error;
      throw error;
    }
    return reply.body;
  }
  tokens(reply, previous = {}) {
    return {
      accessToken: String(reply.access_token),
      tokenType: scheme(reply.token_type),
      ...(Number.isFinite(Number(reply.expires_in)) && { expiresAt: Date.now() + Number(reply.expires_in) * 1000 }),
      // A server that rotates refresh tokens sends a new one; otherwise the old one stays good.
      ...((reply.refresh_token ?? previous.refreshToken) && { refreshToken: String(reply.refresh_token ?? previous.refreshToken) }),
      ...((reply.scope ?? previous.scope) && { scope: String(reply.scope ?? previous.scope) }),
    };
  }
  /**
   * Signs the person in through their browser. `client` is { clientId, clientSecret? } when the
   * person entered an app registration by hand, and `hint` what the server said it needs.
   * A terminal host has no browser: it passes its own `open(address, { redirect })`, which shows
   * the address to the person, and gives the answer with `answer()`. `patience` is how long the
   * answer may take, in milliseconds. `finished({ account, again })` is called once the tokens
   * are written: `again` is true when a sign-in was there before and is replaced, and `account` is
   * the email that the sign-in server says the account has (accountOf), or null.
   *
   * The answer comes back to one port. When another sign-in of this app holds it, a tool that can use
   * another port does (the port of a registration kept for this server, else one from the system). A
   * tool that cannot (an approved client, a client the person typed in, a server with no registration)
   * ends the holder when `followed()` of the holder says that nobody follows it, and is refused, with
   * the holder named, while somebody does. `followed` is a function that says whether a person follows
   * this sign-in at this moment; with none the answer is yes (the window's sign-in has a person in front of its browser).
   *
   * A cancel (`cancel()`) ends the sign-in in any state: before the page, while it waits, after
   * the address was taken and while the token request is out. Nothing is written after it.
   */
  async signIn(server, { client, scope, hint, open = this.open, patience, finished, followed = () => true, redirect: oauthRedirect, answerRedirect } = {}) {
    if (this.flows.has(server.id)) throw new Error("A sign-in for " + server.name + " is already open in your browser.");
    const flow = {
      id: server.id,
      cancelled: false,
      reason: null,
      cancel: () => {},
      abort: () => {},
      name: server.name,
      port: null,
      // (A function that throws is a person who follows: ending a sign-in is the thing to be careful with.)
      followed: () => {
        try {
          return followed() !== false;
        } catch {
          return true;
        }
      },
    };
    // Rejects when the sign-in is cancelled: a request that is out is not waited for then.
    const aborted = new Promise((_resolve, reject) => (flow.abort = () => reject(new Error("Sign-in was cancelled."))));
    aborted.catch(() => {});
    this.flows.set(server.id, flow);
    this.changed();
    let listener;
    let entra = false;
    try {
      const found = await this.discover(server, hint);
      const { meta } = found;
      entra = !!found.entra;
      const saved = this.read(server) ?? {};
      const approved = client ? null : await approvedClient(server.url, meta.issuer);
      const wanted = approved ? approved.scope : entraScope(scope, entra) || found.scope;
      const port = approved ? Number(approved.callback.port || 80) : this.port;
      const missingClient = () =>
        new Error(
          entra
            ? "Microsoft's sign-in doesn't let apps register themselves, and " + server.name + " didn't name a Microsoft app to sign in with. Ask your administrator for the client ID of an app registration for " + server.name + " (a public client that allows http://localhost), and enter it in this server's advanced sign-in settings."
            : "Ask your administrator or the server operator to configure an approved OAuth client for " + server.name + ". You can also enter a client ID in this server's advanced sign-in settings.",
        );
      // Microsoft Entra registers no apps. The client is the one the person entered, else the one the server named in its
      // challenge. That one signs in with a code typed on Microsoft's page (it takes no return address of Botkins'), as
      // does any Entra sign-in from a phone; a client the person entered signs in through this computer's browser.
      if (entra && !approved) {
        const app = client ?? (found.challengeClient ? { clientId: found.challengeClient } : null);
        if (!app) throw missingClient();
        if (!client || (oauthRedirect && !client.clientSecret)) {
          if (!meta.device_authorization_endpoint) throw missingClient();
          return await this.deviceSignIn(server, flow, { found, app, wanted, open, patience, finished, aborted, phone: !!oauthRedirect });
        }
      }
      if (!approved && !client && !meta.registration_endpoint && !saved.registered) throw missingClient();
      // A phone's browser uses its own redirect URI (bounced back to the phone app), so only a client Botkins registers itself can be used.
      if (oauthRedirect && (approved || client))
        throw new Error(server.name + " signs in with a fixed return address on this computer. Sign in from the Botkins app on a computer, or with `botkins tools sign-in`.");
      if (oauthRedirect && !meta.registration_endpoint && !(saved.registered && saved.redirectUri === oauthRedirect)) throw missingClient();
      // The answer comes back to one port. When another sign-in of this app holds it, a tool that can use another port does.
      // A tool that cannot (its return address is fixed) ends a holder that nobody follows, and is refused while somebody does.
      const canMove = !approved && !client && !!meta.registration_endpoint;
      // (A phone's sign-in needs no port here: its answer comes back through `answer`. A free one is taken, so it holds none.)
      if (oauthRedirect) listener = await this.listen(0, undefined, patience);
      const holder = () => (port && !oauthRedirect ? [...this.flows.values()].find((other) => other !== flow && other.port === port) : null);
      const held = (other) => new Error("Another sign-in (to " + other.name + ") is open on this computer and holds the port. Finish it or cancel it, then try again.");
      if (holder() && !canMove) {
        const other = holder();
        if (other.followed()) throw held(other);
        this.cancel(other.id, ENDED_FOR_PORT);
        // Its end frees its port: that is waited for, not for ever.
        for (let waited = 0; holder() && waited < PORT_FREE_MS; waited += 10) await new Promise((resolve) => setTimeout(resolve, 10));
        if (holder()) throw held(holder());
      }
      if (!listener && !holder()) {
        flow.port = port || null;
        try {
          listener = await this.listen(port, approved?.callback, patience);
        } catch (error) {
          flow.port = null;
          if (holder() && !canMove) throw held(holder());
          if (!canMove) throw new Error("Botkins couldn't listen for the sign-in on port " + port + ". Close what is using it and try again.");
        }
      }
      if (!listener) {
        // Another port: first that of a registration kept for this server (it is used again, so none is made), then one from the system.
        const kept = [saved.registered && saved, saved.registration]
          .filter((entry) => entry?.clientId && entry.issuer === found.issuer && entry.tokenEndpoint === meta.token_endpoint)
          .map((entry) => keptPort(entry.redirectUri))
          .filter((other) => other && other !== port);
        for (const other of kept) {
          try {
            listener = await this.listen(other, undefined, patience);
            break;
          } catch {}
        }
        listener ??= await this.listen(0, undefined, patience);
      }
      flow.port = oauthRedirect ? null : listener.port;
      flow.cancel = listener.cancel;
      if (flow.cancelled) throw new Error("Sign-in was cancelled.");
      // Entra takes any port on http://localhost for an app registered with it, and 127.0.0.1 only when that is registered too.
      const redirect = oauthRedirect ?? approved?.redirectUri ?? (entra ? "http://localhost:" + listener.port + "/callback" : redirectUri(listener.port));
      let app = client ?? approved;
      // A secret the person entered was for one sign-in server. It is never sent to another one the
      // server names later; entering it again accepts the new one.
      if (client?.clientSecret && client.boundTo && new URL(meta.token_endpoint).origin !== client.boundTo)
        throw new Error(
          server.name + " now signs in at " + new URL(meta.token_endpoint).host + ", not where its client secret was first used. If that is right, enter the client secret again in this server's sign-in settings.",
        );
      // A registration Botkins made is reused only with the very sign-in server it was made at, and for the
      // same return address. One of a sign-in that was done is in the saved sign-in itself; one of a sign-in
      // that was cancelled or ran out of time is `registration` (below). Neither holds a token.
      const reusable = [saved.registered && saved, saved.registration].find((kept) => kept?.clientId && kept.redirectUri === redirect && kept.issuer === found.issuer && kept.tokenEndpoint === meta.token_endpoint);
      if (!app && reusable) app = { clientId: reusable.clientId, clientSecret: reusable.clientSecret, registered: true };
      if (!app) {
        if (!meta.registration_endpoint) throw missingClient();
        const reply = await this.json(meta.registration_endpoint, {
          method: "POST",
          headers: { "content-type": "application/json", accept: "application/json" },
          body: JSON.stringify({
            client_name: this.clientName,
            redirect_uris: [redirect],
            grant_types: ["authorization_code", "refresh_token"],
            response_types: ["code"],
            token_endpoint_auth_method: "none",
            application_type: "native",
            ...(wanted && { scope: wanted }),
          }),
        });
        if (!reply.ok || !reply.body?.client_id)
          throw new Error(server.name + " didn't accept Botkins' registration" + (reply.body?.error_description ? ": " + String(reply.body.error_description).slice(0, 200) : "."));
        app = { clientId: String(reply.body.client_id), ...(reply.body.client_secret && { clientSecret: String(reply.body.client_secret) }), registered: true };
        // Kept now, in the same place as the sign-in and with the same care, so that a start that is cancelled or
        // runs out of time does not make a new client at the next start. An earlier sign-in's own values stay as they are.
        this.write(server, { ...(this.read(server) ?? {}), registration: { clientId: app.clientId, ...(app.clientSecret && { clientSecret: app.clientSecret }), redirectUri: redirect, issuer: found.issuer, tokenEndpoint: meta.token_endpoint } });
      }
      const verifier = b64(randomBytes(48));
      const state = b64(randomBytes(24));
      const authorize = new URL(meta.authorization_endpoint);
      for (const [key, value] of Object.entries({
        response_type: "code",
        client_id: app.clientId,
        redirect_uri: redirect,
        state,
        code_challenge: b64(createHash("sha256").update(verifier).digest()),
        code_challenge_method: "S256",
        ...(found.sendResource !== false && { resource: found.resource }),
        ...(wanted && { scope: wanted }),
      }))
        authorize.searchParams.set(key, value);
      const answered = listener.wait(state);
      const expectedAnswer = answerRedirect ?? redirect;
      flow.take = (address) => listener.take(address, expectedAnswer);
      await open(authorize.href, { redirect });
      const { code, iss } = await answered;
      // A cancel after the address was taken ends the sign-in too: the token request is not sent.
      if (flow.cancelled) throw new Error("Sign-in was cancelled.");
      // When the server names itself in the answer it must be the one that was asked (RFC 9207),
      // and a server that says it names itself must do so.
      // (Entra's shared address answers for the person's own organization: its issuer is that organization's, on the same host.)
      if ((iss && !sameAddress(iss, found.issuer) && !(entra && entraTenantIssuer(iss, found.issuer))) || (!iss && meta.authorization_response_iss_parameter_supported === true))
        throw new Error("The sign-in answer came from a different server than the one asked. The sign-in is over. Start it again.");
      const request = this.tokenRequest(meta, app, {
        grant_type: "authorization_code",
        code,
        redirect_uri: redirect,
        code_verifier: verifier,
        ...(found.sendResource !== false && { resource: found.resource }),
      });
      request.catch(() => {});
      // A cancel while the request is out ends the sign-in at once; what the request brings is dropped.
      const reply = await Promise.race([request, aborted]);
      // Nothing between this look and the write waits: a cancel is either before it, and nothing is written, or after it.
      if (flow.cancelled) throw new Error("Sign-in was cancelled.");
      if (entra) checkEntraIdToken(reply, found.issuer);
      this.keep(server, found, { clientId: app.clientId, registered: app.registered, clientSecret: app.clientSecret, redirectUri: redirect }, reply, wanted, finished);
      return this.status(server);
    } catch (error) {
      // A sign-in that was ended for a reason says that reason, whichever step it was in.
      if (flow.cancelled && flow.reason) throw new Error(flow.reason);
      // Microsoft names its refusals with a number: they are said in plain words, with the number.
      const plain = entra && !flow.cancelled && entraReason(error?.message, server.name);
      throw plain ? Object.assign(new Error(plain), { code: error?.code }) : error;
    } finally {
      listener?.close();
      this.flows.delete(server.id);
      this.changed();
    }
  }
  /** Writes a finished sign-in to the vault and says so to `finished`. */
  keep(server, found, app, reply, wanted, finished) {
    const { meta } = found;
    const again = !!this.read(server)?.accessToken;
    const account = accountOf(reply);
    this.write(server, {
      grantId: b64(randomBytes(18)),
      issuer: found.issuer,
      tokenEndpoint: meta.token_endpoint,
      ...(meta.revocation_endpoint && { revocationEndpoint: meta.revocation_endpoint }),
      limit: found.limit,
      ...(Array.isArray(meta.token_endpoint_auth_methods_supported) && { authMethods: meta.token_endpoint_auth_methods_supported }),
      resource: found.resource,
      ...(found.sendResource === false && { sendResource: false }),
      url: server.url,
      ...(app.redirectUri && { redirectUri: app.redirectUri }),
      clientId: app.clientId,
      ...(app.registered && { registered: true, ...(app.clientSecret && { clientSecret: app.clientSecret }) }),
      ...this.tokens(reply, { scope: wanted }),
    });
    finished?.({ account, again });
  }
  /**
   * Signs in with a code the person types on the sign-in server's own page (RFC 8628), for a Microsoft app that takes no
   * return address of Botkins'. Nothing comes back to this computer: Botkins asks the token address until the person is
   * done, the code runs out, or the sign-in is cancelled.
   *
   * The page and the code go to `open(page, { code, expiresIn })`. The window has no place for a code, so for it Botkins
   * shows a page of its own on this computer with the code and a link on to Microsoft. A terminal shows the code, and a
   * phone's sign-in hands it to the phone (`phone`).
   */
  async deviceSignIn(server, flow, { found, app, wanted, open, patience, finished, aborted, phone }) {
    const { meta } = found;
    const deviceEndpoint = endpoint(meta.device_authorization_endpoint, "sign-in code address", found.limit);
    if (new URL(deviceEndpoint).origin !== new URL(meta.token_endpoint).origin) throw new Error(server.name + "'s sign-in code address is on a different site than its sign-in server, which Botkins doesn't accept.");
    const asked = await Promise.race([
      this.json(deviceEndpoint, {
        method: "POST",
        headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
        body: new URLSearchParams({ client_id: app.clientId, ...(wanted && { scope: wanted }) }).toString(),
      }),
      aborted,
    ]);
    if (flow.cancelled) throw new Error("Sign-in was cancelled.");
    const given = asked.body ?? {};
    if (!asked.ok || typeof given.device_code !== "string" || typeof given.user_code !== "string" || !/^[A-Za-z0-9-]{4,24}$/.test(given.user_code))
      throw Object.assign(new Error(given.error_description || given.error || "The sign-in server answered " + asked.status + "."), { code: given.error });
    let page;
    try {
      page = new URL(String(given.verification_uri ?? given.verification_url));
    } catch {}
    // The person types the code on the sign-in server's own page, and on no other.
    if (!page || page.protocol !== "https:" || page.username || page.password || !DEVICE_PAGE.test(page.hostname))
      throw new Error(server.name + "'s sign-in named a page to enter its code on that isn't Microsoft's, which Botkins doesn't accept.");
    const lasts = Math.min(Number(given.expires_in) > 0 ? Number(given.expires_in) * 1000 : 900_000, patience ?? SIGN_IN_TIMEOUT);
    const ends = Date.now() + lasts;
    let every = Math.max(1, Number(given.interval) || 5) * 1000;
    let shown = null;
    let wake = () => {};
    flow.cancel = () => wake();
    try {
      if (open === this.open && !phone) {
        shown = await this.codePage(server.name, given.user_code, page.href, lasts);
        await open(shown.url, {});
      } else await open(page.href, { code: given.user_code, expiresIn: Math.round(lasts / 1000) });
      for (;;) {
        await new Promise((resolve) => {
          const timer = setTimeout(resolve, Math.min(every, Math.max(0, ends - Date.now())));
          wake = () => (clearTimeout(timer), resolve());
        });
        if (flow.cancelled) throw new Error("Sign-in was cancelled.");
        if (Date.now() >= ends) throw new Error("The sign-in code ran out before it was entered. Start the sign-in again.");
        try {
          const reply = await Promise.race([this.tokenRequest(meta, app, { grant_type: DEVICE_GRANT, device_code: given.device_code }), aborted]);
          if (flow.cancelled) throw new Error("Sign-in was cancelled.");
          if (found.entra) checkEntraIdToken(reply, found.issuer);
          this.keep(server, found, { clientId: app.clientId }, reply, wanted, finished);
          return this.status(server);
        } catch (error) {
          if (flow.cancelled) throw new Error("Sign-in was cancelled.");
          if (error.code === "authorization_pending") continue;
          if (error.code === "slow_down") {
            every += 5000;
            continue;
          }
          if (error.code === "expired_token") throw new Error("The sign-in code ran out before it was entered. Start the sign-in again.");
          if (error.code === "access_denied" || error.code === "authorization_declined") throw new Error("Sign-in was cancelled.");
          throw error;
        }
      }
    } finally {
      shown?.close();
    }
  }
  /**
   * A page on this computer that shows a sign-in code and leads on to the page to type it on, for the window's own
   * browser. It answers only this computer's own address, and only GET /. Resolves { url, close }.
   */
  codePage(name, code, page, lasts) {
    return new Promise((resolve, reject) => {
      const body =
        "<!doctype html><meta charset=utf-8><meta name=viewport content='width=device-width'><title>Sign in to " + escapeHtml(name) + "</title>" +
        "<body style=\"font:16px system-ui;margin:12vh auto;max-width:30rem;text-align:center;color:#1a1420\">" +
        "<h1 style=\"font-size:1.4rem\">Sign in to " + escapeHtml(name) + "</h1>" +
        "<p>Enter this code on Microsoft's sign-in page:</p>" +
        "<p style=\"font:600 2rem ui-monospace,monospace;letter-spacing:.12em;user-select:all\">" + escapeHtml(code) + "</p>" +
        "<p><a href=\"" + escapeHtml(page) + "\" style=\"display:inline-block;padding:.6rem 1.2rem;border-radius:.6rem;background:#1a1420;color:#fff;text-decoration:none\">Continue to Microsoft</a></p>" +
        "<p style=\"color:#6b6470\">Botkins finishes by itself once you are signed in. You can then close this tab.</p></body>";
      const server = createServer((request, response) => {
        const fine = /^(127\.0\.0\.1|localhost)(:\d+)?$/i.test(String(request.headers.host ?? "")) && request.method === "GET" && request.url === "/";
        response.writeHead(fine ? 200 : 404, { "content-type": "text/html; charset=utf-8", "cache-control": "no-store", "referrer-policy": "no-referrer", "content-security-policy": "default-src 'none'; style-src 'unsafe-inline'" });
        response.end(fine ? body : "Not found");
      });
      server.once("error", reject);
      server.on("clientError", (_error, socket) => socket.destroy());
      server.listen(0, "127.0.0.1", () => {
        const timer = setTimeout(() => close(), lasts);
        const close = () => {
          clearTimeout(timer);
          server.close();
          server.closeAllConnections?.();
        };
        resolve({ url: "http://127.0.0.1:" + server.address().port + "/", close });
      });
    });
  }
  /**
   * Takes a sign-in a paired phone made, so the person doesn't sign in a second time here. The phone
   * hands over its own client and tokens: { clientId, accessToken, refreshToken?, expiresIn?, scope?,
   * redirectUri }. Nothing in the grant chooses an address: every endpoint comes from discovery,
   * exactly as in signIn, so a phone can't point Botkins' tokens anywhere.
   */
  async adopt(server, grant) {
    const text = (value, max) => typeof value === "string" && value.length > 0 && value.length <= max;
    if (
      !grant ||
      typeof grant !== "object" ||
      !text(grant.clientId, 4096) ||
      !text(grant.accessToken, 4096) ||
      (grant.refreshToken != null && !text(grant.refreshToken, 4096)) ||
      (grant.expiresIn != null && !(Number.isFinite(grant.expiresIn) && grant.expiresIn > 0)) ||
      (grant.scope != null && !(typeof grant.scope === "string" && grant.scope.length <= 512)) ||
      !(typeof grant.redirectUri === "string" && grant.redirectUri.length <= 512)
    )
      throw new Error("The phone's sign-in for " + server.name + " is incomplete.");
    const found = await this.discover(server);
    const { meta } = found;
    // A browser sign-in that is still open would write over this one.
    this.cancel(server.id);
    this.write(server, {
      grantId: b64(randomBytes(18)),
      issuer: found.issuer,
      tokenEndpoint: meta.token_endpoint,
      ...(meta.revocation_endpoint && { revocationEndpoint: meta.revocation_endpoint }),
      limit: found.limit,
      ...(Array.isArray(meta.token_endpoint_auth_methods_supported) && { authMethods: meta.token_endpoint_auth_methods_supported }),
      resource: found.resource,
      url: server.url,
      redirectUri: grant.redirectUri,
      clientId: grant.clientId,
      registered: true,
      ...this.tokens({
        access_token: grant.accessToken,
        token_type: "Bearer",
        expires_in: grant.expiresIn ?? undefined,
        refresh_token: grant.refreshToken,
        scope: grant.scope,
      }),
    });
    this.changed();
    return this.status(server);
  }
  /**
   * The answer to an open sign-in, as the address the browser was sent back to, pasted by the
   * person when the browser is on another device. It is judged as the browser's own answer is:
   * `state` must be this sign-in's, and `signIn` then checks `iss`. Throws why an address is
   * turned away; the sign-in stays open for the right one.
   */
  answer(serverId, address) {
    const flow = this.flows.get(serverId);
    if (!flow?.take) throw coded("No sign-in is waiting for that address. Start the sign-in again.", "NO_SIGN_IN");
    flow.take(address);
  }
  cancel(serverId, reason) {
    const flow = this.flows.get(serverId);
    if (!flow) return false;
    if (reason) flow.reason = reason;
    // Whatever state the sign-in is in: before the page, waiting, after the address was taken, with the token request out.
    flow.cancelled = true;
    flow.cancel();
    flow.abort();
    return true;
  }
  /** Forgets a server's tokens, telling the sign-in server when it offers a way to. */
  async signOut(server) {
    const saved = this.read(server);
    this.cancel(server.id);
    this.vault.remove(this.entry(server));
    this.changed();
    if (saved?.revocationEndpoint && (saved.refreshToken || saved.accessToken)) {
      try {
        await this.fetch(endpoint(saved.revocationEndpoint, "sign-out address", saved.limit ?? 0), {
          method: "POST",
          redirect: "manual",
          headers: { "content-type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({ token: saved.refreshToken ?? saved.accessToken, client_id: saved.clientId }),
          signal: AbortSignal.timeout(5000),
        });
      } catch {
        // The tokens are gone from this computer either way.
      }
    }
  }
  /** Marks a server as needing the person to sign in again. */
  lapse(server, saved) {
    if (saved.needsSignIn) return;
    this.write(server, { ...saved, needsSignIn: true });
    this.changed();
  }
  /** Renews a server's access token with its refresh token. One renewal at a time per server. */
  renew(server, client) {
    const running = this.renewals.get(server.id);
    if (running) return running;
    const work = (async () => {
      const saved = this.read(server);
      if (!saved?.refreshToken || saved.needsSignIn) return null;
      // A sign-out, fresh consent, or scope refusal while the token request is out wins over it.
      const unchanged = () => JSON.stringify(this.read(server)) === JSON.stringify(saved);
      try {
        const reply = await this.tokenRequest(
          { token_endpoint: endpoint(saved.tokenEndpoint, "token address", saved.limit ?? 0), token_endpoint_auth_methods_supported: saved.authMethods },
          { clientId: saved.clientId, clientSecret: saved.registered ? saved.clientSecret : client?.clientSecret },
          {
            grant_type: "refresh_token",
            refresh_token: saved.refreshToken,
            ...(saved.resource && saved.sendResource !== false && { resource: saved.resource }),
            // Entra v2 names what a token is for by its scope, never by `resource`.
            ...(saved.sendResource === false && saved.scope && { scope: entraScope(saved.scope, true) }),
          },
        );
        if (!unchanged()) return null;
        const { needsSignIn: _lapsed, ...rest } = saved;
        const next = { ...rest, ...this.tokens(reply, saved) };
        if (!Number.isFinite(Number(reply.expires_in))) delete next.expiresAt;
        this.write(server, next);
        this.changed();
        return next;
      } catch (error) {
        // The sign-in itself has ended (revoked or expired). Anything else may work next time.
        if ((error.code === "invalid_grant" || error.code === "invalid_client") && unchanged()) {
          const { accessToken: _a, refreshToken: _r, expiresAt: _e, ...rest } = saved;
          this.write(server, { ...rest, needsSignIn: true });
          this.changed();
        }
        return null;
      }
    })().finally(() => this.renewals.delete(server.id));
    this.renewals.set(server.id, work);
    return work;
  }
  /**
   * A token for a server's requests, without involving the person: the saved one while it is
   * good, a renewed one when it isn't or when the server turned it down. Returns
   * { accessToken, tokenType, expiresIn? } or null when the person has to sign in.
   * @param request.reason "initial" | "refresh" | "reauth" | "upscope"
   */
  async token(server, { reason = "initial", client, rejectedAccessToken } = {}) {
    let saved = this.read(server);
    if (!saved || saved.needsSignIn) return null;
    // A sign-in made for another address is never sent to this one.
    if (saved.url && saved.url !== server.url) return null;
    // An old challenge must not invalidate a newer sign-in or rotate a newer token.
    if (rejectedAccessToken && saved.accessToken !== rejectedAccessToken) {
      if (reason === "upscope") return null;
      reason = "initial";
    }
    const usable = (s) => !!s?.accessToken && !s.needsSignIn;
    const live = (s) => usable(s) && (!s.expiresAt || s.expiresAt > Date.now());
    const good = (s) => usable(s) && (!s.expiresAt || s.expiresAt - Date.now() > EARLY);
    if (reason === "upscope") {
      this.lapse(server, saved);
      return null;
    }
    if (reason !== "initial" || !good(saved)) {
      const renewed = await this.renew(server, client);
      if (renewed) saved = renewed;
      else {
        saved = this.read(server);
        // The server turned the token down and there is nothing to renew it with: the person signs in again.
        if (saved && reason === "reauth" && !saved.refreshToken) this.lapse(server, saved);
        // A renewal that failed for now (the network, the sign-in server) doesn't end the sign-in:
        // the token is still handed out while it lasts, unless the server just turned it down.
        if (reason === "reauth" || !live(saved)) return null;
      }
    }
    if (!usable(saved)) return null;
    return {
      accessToken: saved.accessToken,
      // A sign-in saved before the spelling was settled is handed out spelled right too.
      tokenType: scheme(saved.tokenType),
      ...(saved.expiresAt && { expiresIn: Math.max(1, Math.round((saved.expiresAt - Date.now()) / 1000)) }),
    };
  }
}
