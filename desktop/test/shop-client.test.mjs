import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ShopClient } from "../desktop/shop-client.mjs";
import { Vault } from "../desktop/vault.mjs";

const config = { clientId: "registered-test-app", exchangeUrl: "https://auth.example.test/shop" };
const signedOut = { connected: false, canConnect: true, canPay: false, canGrant: false };
const session = "test-session-" + "x".repeat(32);

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), "shop-client-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const f = {
    ws: { vault: new Vault(dir), appVersion: "1.2.3" }, now: 1_000_000, requests: [],
    tools: ["get_account", "create_checkout", "get_checkout", "complete_checkout", "create_spend_permission"],
    token: { access_token: "fixture-access", expires_in: 600, token_type: "Bearer", scope: "openid personal_agent",
      capabilities: ["complete_checkout", "create_spend_permission"] },
    fetch: async (url, init) => {
      const body = JSON.parse(init.body);
      const request = { url, headers: new Headers(init.headers), signal: init.signal, body };
      f.requests.push(request);
      if (init.method !== "POST" || init.redirect !== "error" || init.credentials !== "omit") throw new Error("Unexpected transport");
      const override = await f.respond?.(request);
      if (override) return override;
      if (url === config.exchangeUrl + "/start") return Response.json({ session });
      if (url === config.exchangeUrl + "/exchange") return Response.json({ ...f.token, state: body.state });
      if (url === config.exchangeUrl + "/refresh") return Response.json(f.token);
      if (url === config.exchangeUrl + "/revoke") return new Response(null, { status: 204 });
      if (url !== "https://mcp.shop.com/") throw new Error("Unexpected endpoint");
      const result = body.method === "tools/list" ? { tools: f.tools.map(name => ({ name })) }
        : { structuredContent: body.params.name === "get_account" ? { spend_permissions: [] } : { status: "ready_for_complete" } };
      return Response.json({ jsonrpc: "2.0", id: body.id, result });
    },
    client: (options = {}) => new ShopClient(f.ws, { ...config, now: () => f.now, fetch: f.fetch, ...options }),
  };
  return f;
}

test("a registered Shop app signs in with S256 and confirms the shopper before advertising tools", async t => {
  const f = fixture(t);
  const client = f.client();
  assert.deepEqual(await client.status(), signedOut);
  assert.equal(f.requests.length, 0);
  const { approvalUrl } = await client.connect();
  const url = new URL(approvalUrl);
  assert.equal(url.origin + url.pathname, "https://accounts.shop.app/oauth/authorize");
  const params = Object.fromEntries(url.searchParams);
  assert.deepEqual(params, {
    client_id: config.clientId, redirect_uri: config.exchangeUrl + "/callback", response_type: "code",
    scope: "openid personal_agent", resource: "https://mcp.shop.com", code_challenge_method: "S256",
    state: params.state, code_challenge: params.code_challenge,
  });
  assert.match(params.state, /^[A-Za-z0-9_-]{43}$/);
  assert.deepEqual(f.requests[0].body, params);
  assert.ok(!f.requests[0].headers.has("authorization"));
  f.respond = () => new Response(null, { status: 202 });
  assert.deepEqual(await client.status(), signedOut);
  await assert.rejects(client.call("complete_checkout", {}), /connect/i);
  f.respond = null;
  const status = await client.status();
  assert.deepEqual(status, { connected: true, canConnect: true, canPay: true, canGrant: true });
  const exchange = f.requests[2];
  assert.equal(exchange.headers.get("authorization"), `Bearer ${session}`);
  assert.equal(exchange.body.state, params.state);
  assert.equal(createHash("sha256").update(exchange.body.code_verifier).digest("base64url"), params.code_challenge);
  assert.ok(!approvalUrl.includes(exchange.body.code_verifier));
  assert.deepEqual(f.requests.slice(3).map(r => r.body.params.name ?? r.body.method).sort(), ["get_account", "tools/list"]);
  const args = { shop: "fixture.myshopify.com", id: "opaque" };
  assert.deepEqual(await client.call("get_checkout", args), { status: "ready_for_complete" });
  const { headers, body } = f.requests.at(-1);
  assert.equal(headers.get("authorization"), "Bearer fixture-access");
  assert.equal(headers.get("accept"), "application/json, text/event-stream");
  assert.equal(headers.get("mcp-protocol-version"), "2026-07-28");
  assert.equal(headers.get("mcp-method"), "tools/call");
  assert.equal(headers.get("mcp-name"), "get_checkout");
  assert.deepEqual(body.params, { name: "get_checkout", arguments: args, _meta: {
    "io.modelcontextprotocol/protocolVersion": "2026-07-28",
    "io.modelcontextprotocol/clientInfo": { name: "Botkins", version: "1.2.3" },
    "io.modelcontextprotocol/clientCapabilities": {},
  } });
  assert.doesNotMatch(JSON.stringify([client, f.ws.vault.list(), body]), /fixture-access|test-session-/);
  await client.disconnect();
  assert.equal(f.requests.at(-1).url, config.exchangeUrl + "/revoke");
  assert.equal(f.requests.at(-1).headers.get("authorization"), `Bearer ${session}`);
  assert.deepEqual(f.ws.vault.list(), []);
  assert.deepEqual(await client.status(), signedOut);
});

test('fresh Botkins install uses the public registration only after the exchange is ready',async t=>{
  const f=fixture(t);
  let ready=false;
  const c=new ShopClient(f.ws,{ now:()=>f.now,fetch:async (url,opts)=>{
    if (opts.method==='GET') {
      assert.equal(url,'https://auth.botkins.app/shop/v1/health');
      assert.equal(opts.credentials,'omit');
      return new Response(ready?'Botkins Shop exchange ready':'Botkins Shop exchange pending registration');
    }
    assert.equal(url,'https://auth.botkins.app/shop/v1/start');
    return Response.json({session});
  }});
  assert.equal((await c.status()).canConnect,false);
  await assert.rejects(c.connect(),{code:'not_configured'});
  ready=true;f.now+=31000;
  assert.equal((await c.status()).canConnect,true);
  const url=new URL((await c.connect()).approvalUrl);
  assert.equal(url.searchParams.get('redirect_uri'),'https://auth.botkins.app/shop/v1/callback');
  assert.equal(url.searchParams.get('client_id'),'dba38688ae3a6a9f075169e6c0086802');
  assert.equal(url.searchParams.has('client_secret'),false);
  c.close();
});

test("missing, prototype, or unsafe registrations and a locked vault never start sign-in", async t => {
  const f = fixture(t);
  for (const registration of [{ clientId: "" }, { clientId: "5c733ab2-1903-400a-891e-7ba20c09e2a3" },
    { exchangeUrl: "" }, { exchangeUrl: "http://example.test" }, { exchangeUrl: "https://user@example.test" },
    { exchangeUrl: "https://auth.example.test?return=elsewhere" }]) {
    const client = f.client(registration);
    assert.deepEqual(await client.status(), { ...signedOut, canConnect: false });
    await assert.rejects(client.connect(), { code: "not_configured" });
  }
  f.ws.vault.locked = true;
  assert.equal((await f.client().status()).canConnect, false);
  await assert.rejects(f.client().connect(), { code: "vault_locked" });
  assert.equal(f.requests.length, 0);
});

test("wrong state or scope cannot establish a session or send a bearer to Shop", async t => {
  const f = fixture(t);
  const client = f.client();
  for (const bad of [{ state: "another-flow" }, { scope: "openid" }, { refresh_token: "not-for-a-client" }]) {
    await client.connect();
    f.respond = ({ url, body }) => url.endsWith("/exchange") && Response.json({ ...f.token, state: body.state, ...bad });
    await assert.rejects(client.status(), { code: "invalid_response" });
    assert.deepEqual(f.ws.vault.list(), []);
    assert.equal(f.requests.at(-1).url, config.exchangeUrl + "/revoke");
    assert.deepEqual(await client.status(), signedOut);
  }
  assert.ok(f.requests.every(r => r.url.startsWith(config.exchangeUrl + "/")));
});

test("Shop must advertise a tool and the application must be approved for it", async t => {
  const f = fixture(t);
  f.token.capabilities = ["create_spend_permission"];
  f.tools = f.tools.filter(name => name !== "create_spend_permission");
  const client = f.client();
  await client.connect();
  assert.deepEqual(await client.status(), { ...signedOut, connected: true });
  await assert.rejects(client.call("complete_checkout", {}), { code: "unavailable" });
  await assert.rejects(client.call("create_spend_permission", {}), { code: "unavailable" });
  f.respond = ({ body }) => body.method === "tools/list" && Response.json({ jsonrpc: "2.0", id: body.id, result:
    body.params.cursor === "more" ? { tools: [{ name: "create_spend_permission" }] }
      : { tools: f.tools.map(name => ({ name })), nextCursor: "more" } });
  assert.deepEqual(await client.status(), { ...signedOut, connected: true, canGrant: true });
  assert.ok(!f.requests.some(r => ["complete_checkout", "create_spend_permission"].includes(r.body.params?.name)));
});

test("Wallet cannot start direct checkout when Shop cannot read back a purchase", async t => {
  const f = fixture(t);
  const client = f.client();
  await client.connect();
  await client.status();
  f.tools = f.tools.filter(name => name !== "get_checkout");
  assert.equal((await client.status()).canPay, false);
  await assert.rejects(client.call("complete_checkout", {}), { code: "unavailable" });
});

test("restart uses only the bound service session and simultaneous calls share one refresh", async t => {
  const f = fixture(t);
  const client = f.client();
  await client.connect();
  await client.status();
  const [entry] = f.ws.vault.list();
  assert.equal(entry.owner, "shop-wallet");
  assert.doesNotMatch(f.ws.vault.get(entry.id), /fixture-access|code_verifier/);
  for (const change of [{ clientId: "another-app" }, { exchangeUrl: "https://different.example.test" }]) {
    await assert.rejects(f.client(change).status(), { code: "registration_changed" });
  }
  f.requests.length = 0;
  const restarted = f.client();
  await restarted.status();
  assert.equal(f.requests[0].url, config.exchangeUrl + "/refresh");
  assert.equal(f.requests[0].headers.get("authorization"), `Bearer ${session}`);
  f.now += 590_000;
  f.token.access_token = "renewed";
  f.requests.length = 0;
  await Promise.all([restarted.call("get_checkout", {}), restarted.call("get_account"), restarted.status()]);
  assert.equal(f.requests.filter(r => r.url.endsWith("/refresh")).length, 1);
  for (const r of f.requests.filter(r => r.body.method)) assert.equal(r.headers.get("authorization"), "Bearer renewed");
  f.ws.vault.remove(entry.id);
  await assert.rejects(restarted.call("complete_checkout", {}), { code: "not_connected" });
});

test("denied sign-in or a revoked service session allows a fresh owner-initiated connection", async t => {
  const f = fixture(t);
  const client = f.client();
  const { approvalUrl } = await client.connect();
  f.respond = ({ url }) => url.endsWith("/exchange") && new Response(null, { status: 403 });
  await assert.rejects(client.status(), { code: "access_denied" });
  f.respond = null;
  assert.notEqual((await client.connect()).approvalUrl, approvalUrl);
  await client.status();
  f.now += 600_000;
  f.respond = ({ url }) => url.endsWith("/refresh") && new Response(null, { status: 401 });
  assert.deepEqual(await client.status(), signedOut);
  assert.deepEqual(f.ws.vault.list(), []);
  await assert.rejects(client.call("get_account"), { code: "not_connected" });
});

test("an exchanged token is not a connection when Shop rejects get_account", async t => {
  const f = fixture(t);
  const client = f.client();
  await client.connect();
  f.respond = ({ body }) => body.params?.name === "get_account" && new Response(null, { status: 401 });
  assert.deepEqual(await client.status(), signedOut);
  assert.deepEqual(f.ws.vault.list(), []);
  assert.equal(f.requests.at(-1).url, config.exchangeUrl + "/revoke");
  assert.ok(!f.requests.some(r => r.body.method === "tools/list"));
});

test("an uncertain or rejected checkout never replays, leaks a response, or uses a rejected token again", async t => {
  const f = fixture(t);
  const client = f.client();
  await client.connect();
  await client.status();
  for (const outcome of ["ambiguous_outcome", "wrong_id", "transport", "401"]) {
    f.requests.length = 0;
    f.respond = ({ body }) => {
      if (outcome === "transport") throw new Error("fixture-access");
      if (outcome === "401") return new Response("fixture-access", { status: 401 });
      if (outcome === "wrong_id") return Response.json({ jsonrpc: "2.0", id: "wrong", result: { structuredContent: { status: "completed" } } });
      return Response.json({ jsonrpc: "2.0", id: body.id, result: { isError: true, content: [{ text: "fixture-access" }],
        _meta: { "com.shopify/error": { code: "ambiguous_outcome" } } } });
    };
    await assert.rejects(client.call("complete_checkout", { id: "private-checkout" }), error => {
      assert.doesNotMatch(String(error) + JSON.stringify(error), /fixture-access|private-checkout/);
      if (outcome === "ambiguous_outcome") assert.equal(error.code, outcome);
      return true;
    });
    assert.equal(f.requests.filter(r => r.body.params?.name === "complete_checkout").length, 1);
  }
  f.respond = null;
  f.token.access_token = "replacement";
  await client.call("get_checkout", { id: "private-checkout" });
  assert.equal(f.requests.at(-1).headers.get("authorization"), "Bearer replacement");
});

test("disconnect cancels a pending exchange even if the service answers late", async t => {
  const f = fixture(t);
  const client = f.client();
  await client.connect();
  const exchange = Promise.withResolvers();
  f.respond = ({ url }) => url.endsWith("/exchange") && exchange.promise;
  const pending = client.status();
  const request = f.requests.at(-1);
  await client.disconnect();
  assert.equal(request.signal.aborted, true);
  exchange.resolve(Response.json({ ...f.token, state: request.body.state }));
  await assert.rejects(pending, { name: "AbortError" });
  assert.deepEqual(f.ws.vault.list(), []);
  assert.deepEqual(await client.status(), signedOut);
});

test("cancellation during shared renewal stops only that call, and failed revocation still clears local access", { timeout: 3000 }, async t => {
  const f = fixture(t);
  const client = f.client();
  await client.connect();
  await client.status();
  f.now += 600_000;
  const refresh = Promise.withResolvers();
  const stop = new AbortController();
  f.respond = ({ url }) => url.endsWith("/refresh") && refresh.promise;
  const checkout = client.call("complete_checkout", {}, { signal: stop.signal });
  const read = client.call("get_checkout", {});
  stop.abort();
  await assert.rejects(checkout, { name: "AbortError" });
  refresh.resolve(Response.json(f.token));
  assert.equal((await read).status, "ready_for_complete");
  assert.ok(!f.requests.some(r => r.body.params?.name === "complete_checkout"));
  f.respond = () => new Response(null, { status: 503 });
  await assert.rejects(client.disconnect(), { code: "revoke_failed" });
  assert.deepEqual(await client.status(), signedOut);
  assert.deepEqual(f.ws.vault.list(), []);
});

test("closing the workspace cancels in-flight calls without signing the owner out", { timeout: 3000 }, async t => {
  const f = fixture(t);
  const client = f.client();
  await client.connect();
  await client.status();
  const sent = Promise.withResolvers();
  const response = Promise.withResolvers();
  f.respond = request => { sent.resolve(request); return response.promise; };
  const checkout = client.call("get_checkout", {});
  const request = await sent.promise;
  client.close();
  assert.equal(request.signal.aborted, true);
  response.resolve(Response.json({ jsonrpc: "2.0", id: request.body.id, result: { structuredContent: { status: "completed" } } }));
  await assert.rejects(checkout, { name: "AbortError" });
  f.respond = null;
  assert.equal((await f.client().status()).connected, true);
});
