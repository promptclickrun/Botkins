// Signing in to an MCP server behind Microsoft Entra ID (desktop/oauth.mjs), against a stand-in for Entra and
// for a server like WorkIQ. Entra's shared sign-in addresses describe themselves with a template issuer
// ("{tenantid}"), register no apps, and name the app to use in the server's challenge (client_id).
import assert from "node:assert/strict";
import test from "node:test";
import { entraDescribes, entraReason, McpOAuth } from "../desktop/oauth.mjs";
import { phoneSignIns } from "../desktop/phone-signin.mjs";

const LOGIN = "https://login.microsoftonline.com";
const MCP = "https://workiq.example.com/mcp";
const APP = "fdcc1f02-fc51-4226-8753-f668596af7f7";
const TENANT = "72f988bf-86f1-41af-91ab-2d7cd011db47";
const SCOPE = APP + "/WorkIQAgent.Ask";

/** A vault in memory, as desktop/vault.mjs has it. */
function memoryVault() {
  const items = new Map();
  return {
    revision: 0,
    get: (id) => items.get(id)?.secret ?? null,
    put(secret, meta, id) {
      items.set(id, { secret, meta });
      this.revision++;
      return id;
    },
    remove(id) {
      items.delete(id);
      this.revision++;
    },
    has: (id) => items.has(id),
  };
}

const idToken = (claims) => "e30." + Buffer.from(JSON.stringify(claims)).toString("base64url") + ".c2ln";

/**
 * The stand-in: a fetch that answers for the MCP server and for Entra. `options.host` and `options.tenantPath` move the
 * sign-in server; `options.doc(doc)` changes Entra's description; `options.challenge` is the 401's header.
 */
function entra(options = {}) {
  const host = options.host ?? LOGIN;
  const path = options.tenantPath ?? "organizations";
  const log = [];
  const state = { pending: options.pending ?? 1, codes: new Map(), refresh: new Set(), tokenError: null, deviceError: null, claims: options.claims ?? { tid: TENANT, iss: LOGIN + "/" + TENANT + "/v2.0", email: "ada@contoso.com" } };
  const json = (status, body, headers = {}) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...headers } });
  const issue = (scope) => {
    const refresh = "refresh-" + Math.random().toString(36).slice(2);
    state.refresh.add(refresh);
    return json(200, { access_token: "access-" + Math.random().toString(36).slice(2), token_type: "Bearer", expires_in: 3600, refresh_token: refresh, scope, ...(state.claims && { id_token: idToken(state.claims) }) });
  };
  const fetch = async (input, init = {}) => {
    const url = new URL(String(input));
    const body = typeof init.body === "string" ? init.body : "";
    log.push({ method: init.method ?? "GET", url: url.href, body });
    const form = new URLSearchParams(body);
    if (url.href === MCP && init.method === "POST")
      return json(401, { error: "invalid_token" }, { "www-authenticate": options.challenge ?? 'Bearer realm="", authorization_uri="' + LOGIN + '/common/oauth2/authorize", client_id="' + APP + '", resource_metadata="https://workiq.example.com/.well-known/oauth-protected-resource/mcp"' });
    if (url.href === "https://workiq.example.com/.well-known/oauth-protected-resource/mcp")
      return json(200, { resource: MCP, authorization_servers: [host + "/" + path + "/v2.0"], scopes_supported: [SCOPE], bearer_methods_supported: ["header"] });
    if (url.origin === host && url.pathname === "/" + path + "/v2.0/.well-known/openid-configuration") {
      const base = host + "/" + path + "/oauth2/v2.0/";
      const doc = {
        issuer: host + "/{tenantid}/v2.0",
        authorization_endpoint: base + "authorize",
        token_endpoint: base + "token",
        device_authorization_endpoint: base + "devicecode",
        token_endpoint_auth_methods_supported: ["client_secret_post", "private_key_jwt", "client_secret_basic"],
        response_types_supported: ["code", "id_token", "code id_token", "id_token token"],
      };
      return json(200, options.doc ? options.doc(doc) : doc);
    }
    if (url.origin === host && url.pathname === "/" + path + "/oauth2/v2.0/devicecode" && init.method === "POST") {
      if (state.deviceError) return json(400, state.deviceError);
      state.device = { client: form.get("client_id"), scope: form.get("scope") };
      return json(200, { user_code: "FC7FQXJWQ", device_code: "device-" + Math.random().toString(36).slice(2), verification_uri: "https://login.microsoft.com/device", expires_in: 900, interval: 1 });
    }
    if (url.origin === host && url.pathname === "/" + path + "/oauth2/v2.0/token" && init.method === "POST") {
      if (state.tokenError) return json(400, state.tokenError);
      // Entra v2 refuses `resource` together with `scope` in some flows. The stand-in refuses it always, so it is never sent.
      if (form.has("resource")) return json(400, { error: "invalid_request", error_description: "AADSTS9002313: Invalid request. Request is malformed or invalid." });
      const grant = form.get("grant_type");
      if (grant === "urn:ietf:params:oauth:grant-type:device_code") {
        if (state.pending-- > 0) return json(400, { error: "authorization_pending", error_description: "AADSTS70016: OAuth 2.0 device flow error. Authorization is pending." });
        return issue(state.device.scope);
      }
      if (grant === "authorization_code") {
        const code = state.codes.get(form.get("code"));
        if (!code || code.redirect !== form.get("redirect_uri")) return json(400, { error: "invalid_grant", error_description: "AADSTS70008: The code is wrong." });
        return issue(code.scope);
      }
      if (grant === "refresh_token") {
        if (!state.refresh.delete(form.get("refresh_token"))) return json(400, { error: "invalid_grant", error_description: "AADSTS70000: bad refresh." });
        return issue(form.get("scope"));
      }
    }
    return json(404, { error: "not_found" });
  };
  /** Plays the person's browser on Entra's sign-in page: it comes back to Botkins' address with a code, or with `error`. */
  const browser = async (address) => {
    const asked = new URL(address);
    const back = new URL(asked.searchParams.get("redirect_uri"));
    back.searchParams.set("state", asked.searchParams.get("state"));
    if (options.refuse) {
      back.searchParams.set("error", "invalid_request");
      back.searchParams.set("error_description", options.refuse);
    } else {
      const code = "code-" + Math.random().toString(36).slice(2);
      state.codes.set(code, { redirect: asked.searchParams.get("redirect_uri"), scope: asked.searchParams.get("scope") });
      back.searchParams.set("code", code);
    }
    await globalThis.fetch(back);
  };
  return { fetch, log, state, browser };
}

const server = { id: "wq", name: "WorkIQ", url: MCP };

test("Entra's template issuer is accepted only for its shared addresses on its own hosts, with its endpoints under the path that was asked", () => {
  const doc = (host, path) => ({ issuer: host + "/{tenantid}/v2.0", authorization_endpoint: host + "/" + path + "/oauth2/v2.0/authorize", token_endpoint: host + "/" + path + "/oauth2/v2.0/token" });
  for (const host of [LOGIN, "https://login.microsoftonline.us", "https://login.partner.microsoftonline.cn"])
    for (const path of ["common", "organizations", "consumers"]) assert.equal(entraDescribes(doc(host, path), new URL(host + "/" + path + "/v2.0")), true, host + " " + path);
  // Another host that says the same: not Entra.
  assert.equal(entraDescribes(doc("https://login.example.com", "organizations"), new URL("https://login.example.com/organizations/v2.0")), false);
  assert.equal(entraDescribes(doc("https://login.microsoftonline.com.evil.example", "organizations"), new URL("https://login.microsoftonline.com.evil.example/organizations/v2.0")), false);
  // An organization's own address names its own issuer, and needs no exception.
  assert.equal(entraDescribes(doc(LOGIN, TENANT), new URL(LOGIN + "/" + TENANT + "/v2.0")), false);
  // Endpoints under another path than the one asked, or on another host.
  assert.equal(entraDescribes(doc(LOGIN, "common"), new URL(LOGIN + "/organizations/v2.0")), false);
  assert.equal(entraDescribes({ ...doc(LOGIN, "organizations"), token_endpoint: "https://evil.example/organizations/oauth2/v2.0/token" }, new URL(LOGIN + "/organizations/v2.0")), false);
  // Plain http, or the v1 address.
  assert.equal(entraDescribes(doc("http://login.microsoftonline.com", "organizations"), new URL("http://login.microsoftonline.com/organizations/v2.0")), false);
  assert.equal(entraDescribes(doc(LOGIN, "organizations"), new URL(LOGIN + "/organizations")), false);
});

test("a server behind Entra signs in with the app its challenge names, by a code typed on Microsoft's page, asking for its scope and offline_access, never `resource`", async () => {
  const fake = entra({ pending: 2 });
  const vault = memoryVault();
  const shown = [];
  const oauth = new McpOAuth({ vault, fetch: fake.fetch, open: async () => assert.fail("a code sign-in from a terminal or phone has its own open") });
  let finished = null;
  const auth = await oauth.signIn(server, { open: async (page, extra) => void shown.push({ page, ...extra }), finished: (value) => (finished = value) });
  assert.equal(auth.signedIn, true);
  assert.equal(auth.canRenew, true);
  assert.equal(auth.issuer, LOGIN + "/organizations/v2.0", "the sign-in server is the address that was asked, not the template");
  assert.deepEqual(shown, [{ page: "https://login.microsoft.com/device", code: "FC7FQXJWQ", expiresIn: 300 }], "the code lasts as long as the sign-in may take");
  assert.deepEqual(fake.state.device, { client: APP, scope: SCOPE + " offline_access" });
  assert.deepEqual(finished, { account: "ada@contoso.com", again: false });
  assert.ok(!fake.log.some((r) => r.body.includes("resource=")), "Entra v2 is never sent `resource`");
  // No registration was tried: Entra has none.
  assert.ok(!fake.log.some((r) => /register/.test(r.url)));
  // A renewal asks for the same scope, still without `resource`.
  const before = JSON.parse(vault.get("mcp-oauth-wq")).accessToken;
  const token = await oauth.token(server, { reason: "refresh" });
  assert.ok(token.accessToken && token.accessToken !== before);
  const renewal = new URLSearchParams(fake.log.findLast((r) => r.url.endsWith("/token")).body);
  assert.equal(renewal.get("grant_type"), "refresh_token");
  assert.equal(renewal.get("scope"), SCOPE + " offline_access");
  assert.equal(renewal.get("client_id"), APP);
  assert.equal(renewal.has("resource"), false);
});

test("in the window a code sign-in opens a page on this computer that shows the code and leads on to Microsoft", async () => {
  const fake = entra({ pending: 1 });
  let page = null;
  const oauth = new McpOAuth({
    vault: memoryVault(),
    fetch: fake.fetch,
    open: async (url) => {
      page = url;
      const text = await (await globalThis.fetch(url)).text();
      assert.match(text, /FC7FQXJWQ/);
      assert.match(text, /href="https:\/\/login\.microsoft\.com\/device"/);
      // Only GET / of this computer's own address.
      assert.equal((await globalThis.fetch(url + "other")).status, 404);
      assert.equal((await globalThis.fetch(url, { method: "POST" })).status, 404);
    },
  });
  assert.equal((await oauth.signIn(server)).signedIn, true);
  assert.match(page, /^http:\/\/127\.0\.0\.1:\d+\/$/);
  await assert.rejects(globalThis.fetch(page), "the page is gone once the sign-in is over");
});

test("a client ID the person entered goes before the challenge's, and signs in through the browser on http://localhost with PKCE", async () => {
  const fake = entra();
  const oauth = new McpOAuth({ vault: memoryVault(), fetch: fake.fetch, open: (url) => fake.browser(url), port: 0 });
  const auth = await oauth.signIn(server, { client: { clientId: "11111111-2222-3333-4444-555555555555" } });
  assert.equal(auth.signedIn, true);
  const exchange = new URLSearchParams(fake.log.find((r) => r.url.endsWith("/token")).body);
  assert.equal(exchange.get("client_id"), "11111111-2222-3333-4444-555555555555");
  assert.match(exchange.get("redirect_uri"), /^http:\/\/localhost:\d+\/callback$/);
  assert.ok(exchange.get("code_verifier").length >= 43);
  assert.equal(exchange.has("resource"), false);
  assert.ok(!fake.log.some((r) => /devicecode/.test(r.url)), "no code sign-in with the person's own app");
});

test("Microsoft's refusals are said in plain words with their AADSTS number", async () => {
  // The person's own app doesn't list Botkins' return address.
  const wrongReturn = entra({ refuse: "AADSTS50011: The redirect URI 'http://localhost:1/callback' specified in the request does not match the redirect URIs configured for the application." });
  const oauth = new McpOAuth({ vault: memoryVault(), fetch: wrongReturn.fetch, open: (url) => wrongReturn.browser(url), port: 0 });
  await assert.rejects(oauth.signIn(server, { client: { clientId: "11111111-2222-3333-4444-555555555555" } }), (error) => {
    assert.match(error.message, /doesn't list Botkins' return address \(AADSTS50011\)\.$/);
    return true;
  });
  // The organization must consent first.
  const consent = entra();
  consent.state.tokenError = { error: "invalid_grant", error_description: "AADSTS65001: The user or administrator has not consented to use the application with ID 'fdcc1f02'. Trace ID: 1" };
  await assert.rejects(new McpOAuth({ vault: memoryVault(), fetch: consent.fetch, open: async () => {} }).signIn(server, { open: async () => {} }), /hasn't agreed to let this app use WorkIQ.*\(AADSTS65001\)\.$/);
  // An administrator must approve the app.
  const admin = entra();
  admin.state.deviceError = { error: "invalid_client", error_description: "AADSTS90094: The grant requires admin permission." };
  await assert.rejects(new McpOAuth({ vault: memoryVault(), fetch: admin.fetch, open: async () => {} }).signIn(server, { open: async () => {} }), /administrator of your organization has to approve WorkIQ before you can sign in \(AADSTS90094\)\.$/);
  // Any other number is still said, with Microsoft's own first sentence and no trace ids.
  assert.equal(entraReason("AADSTS123456: Something odd happened. Trace ID: abc", "WorkIQ"), "Microsoft refused the sign-in to WorkIQ: Something odd happened (AADSTS123456).");
  assert.equal(entraReason("no number here", "WorkIQ"), null);
});

test("a token answer whose id token doesn't name a real organization is refused, and nothing is kept", async () => {
  for (const claims of [{ tid: "{tenantid}", iss: LOGIN + "/{tenantid}/v2.0" }, { tid: TENANT, iss: "https://evil.example/" + TENANT + "/v2.0" }, { email: "x@y.z" }]) {
    const fake = entra({ claims, pending: 0 });
    const vault = memoryVault();
    await assert.rejects(new McpOAuth({ vault, fetch: fake.fetch, open: async () => {} }).signIn(server, { open: async () => {} }), /didn't name a real organization/);
    assert.equal(vault.get("mcp-oauth-wq"), null);
  }
  // No id token at all is fine: there is nothing to check.
  const plain = entra({ claims: null, pending: 0 });
  assert.equal((await new McpOAuth({ vault: memoryVault(), fetch: plain.fetch, open: async () => {} }).signIn(server, { open: async () => {} })).signedIn, true);
});

test("a template issuer anywhere but Entra's shared addresses is still refused", async () => {
  for (const options of [{ host: "https://login.example.com" }, { tenantPath: TENANT }, { doc: (doc) => ({ ...doc, token_endpoint: doc.token_endpoint.replace("/organizations/", "/common/") }) }]) {
    const fake = entra(options);
    await assert.rejects(new McpOAuth({ vault: memoryVault(), fetch: fake.fetch, open: async () => {} }).signIn(server, { open: async () => {} }), /couldn't find how to sign in to WorkIQ/);
  }
});

test("with no app named in the challenge and none entered, the error names the Entra case", async () => {
  const fake = entra({ challenge: 'Bearer resource_metadata="https://workiq.example.com/.well-known/oauth-protected-resource/mcp"' });
  await assert.rejects(new McpOAuth({ vault: memoryVault(), fetch: fake.fetch, open: async () => {} }).signIn(server), /Microsoft's sign-in doesn't let apps register themselves.*enter it in this server's advanced sign-in settings\./);
  // A client_id in the challenge that isn't a Microsoft app id is not used.
  const odd = entra({ challenge: 'Bearer client_id="evil", resource_metadata="https://workiq.example.com/.well-known/oauth-protected-resource/mcp"' });
  await assert.rejects(new McpOAuth({ vault: memoryVault(), fetch: odd.fetch, open: async () => {} }).signIn(server), /doesn't let apps register themselves/);
});

test("a code page that isn't Microsoft's is refused", async () => {
  const fake = entra();
  const original = fake.fetch;
  const fetch = async (input, init) => {
    const response = await original(input, init);
    if (!String(input).endsWith("/devicecode")) return response;
    return new Response(JSON.stringify({ ...(await response.json()), verification_uri: "https://evil.example/device" }), { status: 200 });
  };
  await assert.rejects(new McpOAuth({ vault: memoryVault(), fetch, open: async () => {} }).signIn(server, { open: async () => {} }), /isn't Microsoft's/);
});

test("from a phone a server behind Entra signs in with a code: the phone gets it, and asks until the computer sees the sign-in done", async () => {
  const fake = entra({ pending: 2 });
  const oauth = new McpOAuth({ vault: memoryVault(), fetch: fake.fetch, open: async () => assert.fail("the phone opens the page") });
  const owner = { signIn: (_id, options) => oauth.signIn(server, options), answerSignIn: (id, address) => oauth.answer(id, address), cancelSignIn: (id) => oauth.cancel(id) };
  const phone = phoneSignIns(() => owner);
  const started = await phone.start("wq");
  assert.equal(started.url, "https://login.microsoft.com/device");
  assert.equal(started.code, "FC7FQXJWQ");
  // The first ask comes back before the sign-in is done; a later one has it.
  assert.deepEqual(await phone.finish("wq", "", { waitMs: 50 }), { pending: true });
  let done;
  for (let i = 0; i < 100 && !(done && !done.pending); i++) done = await phone.finish("wq", "", { waitMs: 500 });
  assert.equal(done.signedIn, true);
  // Asked once more just after the end, it still says so.
  assert.equal((await phone.finish("wq", "")).signedIn, true);
});

test("a code sign-in can be cancelled while it waits, and keeps nothing", async () => {
  const fake = entra({ pending: 1000 });
  const vault = memoryVault();
  const oauth = new McpOAuth({ vault, fetch: fake.fetch, open: async () => {} });
  let shown;
  const opened = new Promise((resolve) => (shown = resolve));
  const signing = oauth.signIn(server, { open: async () => shown() });
  await opened;
  oauth.cancel("wq");
  await assert.rejects(signing, /cancelled/);
  assert.equal(vault.get("mcp-oauth-wq"), null);
});
