import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createShopExchange } from "./exchange.mts";

const issuer = "https://accounts.shop.app";
const clientId = "fixture-app";
const exchangeUrl = "https://auth.example.test/shop/v1";
const random = () => randomBytes(32).toString("base64url");
const token = { access_token: "fixture-access", refresh_token: "fixture-refresh", token_type: "Bearer",
  scope: "openid personal_agent", expires_in: 600, id_token: "private-id", capabilities: ["complete_checkout"] };

async function fixture(t, options = {}) {
  const calls = [];
  const f = { calls, now: 1_000_000, reply: () => Response.json(token) };
  const server = createShopExchange({ clientId, exchangeUrl, clientSecret: "fixture-secret", key: random(),
    database: ":memory:", now: () => f.now, ...options,
    fetch: async (url, init) => {
      const call = { url, ...init, form: Object.fromEntries(new URLSearchParams(init.body)) };
      calls.push(call);
      return f.reply(call);
    },
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  f.stop = () => server[Symbol.asyncDispose]();
  t.after(() => server.listening && f.stop());
  const base = `http://127.0.0.1:${server.address().port}/shop/v1`;
  f.received = () => new Promise(resolve => server.once("request", req => req.once("end", () => setImmediate(resolve))));
  f.request = (path, init) => fetch(base + path, { ...init, redirect: "error" });
  f.post = (path, data, session) => f.request(path, { method: "POST", body: JSON.stringify(data),
    headers: { "Content-Type": "application/json", ...(session && { Authorization: `Bearer ${session}` }) } });
  f.callback = params => f.request("/callback?" + new URLSearchParams({ iss: issuer, ...params }));
  f.start = async () => {
    const state = random(), code_verifier = random();
    const params = { client_id: clientId, redirect_uri: exchangeUrl + "/callback", response_type: "code",
      scope: token.scope, resource: "https://mcp.shop.com", state, code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(code_verifier).digest("base64url") };
    const start = await f.post("/start", params);
    assert.equal(start.status, 200);
    const { session } = await start.json();
    assert.match(session, /^[\w-]{43}$/);
    return { params, session, proof: { state, code_verifier },
      exchange: () => f.post("/exchange", { state, code_verifier }, session),
      approve: () => f.callback({ state, code: "phone-code" }),
      refresh: () => f.post("/refresh", {}, session), revoke: () => f.post("/revoke", {}, session) };
  };
  return f;
}

test("a cookie-free phone callback reaches only the originating desktop and is redeemed once", async t => {
  const f = await fixture(t);
  const a = await f.start(), b = await f.start();
  assert.equal((await a.exchange()).status, 202);
  const page = await a.approve();
  assert.equal(page.status, 200);
  assert.equal(page.headers.get("cache-control"), "no-store");
  assert.equal(page.headers.get("referrer-policy"), "no-referrer");
  assert.equal(page.headers.get("set-cookie"), null);
  const text = await page.text();
  assert.match(text, /return to .*wallet/i);
  for (const value of [a.session, a.proof.state, "phone-code", "fixture-"]) assert.ok(!text.includes(value));
  assert.equal((await a.approve()).status, 410);
  assert.equal((await b.exchange()).status, 202);
  assert.equal((await f.post("/exchange", a.proof, b.session)).status, 403);
  assert.equal((await f.post("/exchange", { ...a.proof, code_verifier: random() }, a.session)).status, 403);
  assert.equal(f.calls.length, 0);
  const result = await a.exchange();
  assert.equal(result.status, 200);
  assert.equal(result.headers.get("cache-control"), "no-store");
  assert.deepEqual(await result.json(), { access_token: token.access_token, token_type: "Bearer", expires_in: 600,
    scope: token.scope, state: a.proof.state, capabilities: [] });
  assert.equal((await a.exchange()).status, 410);
  assert.equal(f.calls.length, 1);
  const [call] = f.calls;
  assert.equal(call.url, issuer + "/oauth/token");
  assert.equal(call.method, "POST");
  assert.equal(call.redirect, "error");
  assert.deepEqual(call.form, { grant_type: "authorization_code", code: "phone-code", client_id: clientId,
    client_secret: "fixture-secret", redirect_uri: exchangeUrl + "/callback", code_verifier: a.proof.code_verifier });
});

test("a restart preserves only sealed credentials; refresh rotates before the next refresh or sign-out", async t => {
  const dir = mkdtempSync(join(tmpdir(), "shop-exchange-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const options = { database: join(dir, "sessions.sqlite"), key: random(), capabilities: ["create_spend_permission"] };
  const f = await fixture(t, options);
  const a = await f.start();
  await a.approve();
  await f.stop();
  const second = await fixture(t, options);
  const initial = await second.post("/exchange", a.proof, a.session);
  assert.equal(initial.status, 200);
  assert.deepEqual((await initial.json()).capabilities, options.capabilities);
  second.reply = () => Response.json({ ...token, refresh_token: "rotated", scope: "personal_agent" });
  const renewed = await second.post("/refresh", {}, a.session);
  assert.equal(renewed.status, 200);
  assert.deepEqual(await renewed.json(), { access_token: token.access_token, token_type: "Bearer", expires_in: 600,
    scope: "personal_agent", capabilities: options.capabilities });
  assert.deepEqual(second.calls[1].form, { grant_type: "refresh_token", refresh_token: token.refresh_token,
    client_id: clientId, client_secret: "fixture-secret" });
  await second.stop();
  const bytes = readFileSync(options.database);
  for (const value of [a.session, a.proof.state, a.proof.code_verifier, "phone-code", "fixture-", "rotated"]) {
    assert.ok(!bytes.includes(value));
  }
  const third = await fixture(t, options);
  third.reply = () => Response.json({ access_token: "new", token_type: "bearer", expires_in: 150 });
  const next = await third.post("/refresh", {}, a.session);
  assert.equal((await next.json()).scope, "personal_agent");
  assert.equal(third.calls[0].form.refresh_token, "rotated");
  third.reply = () => new Response(null, { status: 200 });
  assert.equal((await third.post("/revoke", {}, a.session)).status, 204);
  assert.equal(third.calls[1].url, issuer + "/oauth/revoke");
  assert.deepEqual(third.calls[1].form, { token: "rotated", token_type_hint: "refresh_token",
    client_id: clientId, client_secret: "fixture-secret" });
  assert.equal((await third.post("/refresh", {}, a.session)).status, 410);
  assert.equal(third.calls.length, 2);
});

test("temporary failures preserve the grant; an invalid grant ends it and a failed revoke cannot restore it", async t => {
  const f = await fixture(t);
  const a = await f.start(), b = await f.start();
  for (const flow of [a, b]) {
    await flow.approve();
    assert.equal((await flow.exchange()).status, 200);
  }
  for (const failure of [() => { throw new Error("fixture-secret"); }, () => new Response("private", { status: 503 }),
    () => Response.json({ error: "invalid_client" }, { status: 401 }), () => Response.json({ ...token, scope: "openid" })]) {
    f.reply = failure;
    const res = await a.refresh();
    assert.equal(res.status, 502);
    assert.doesNotMatch(await res.text(), /private|fixture-|openid/);
  }
  f.reply = () => Response.json({ error: "invalid_grant" }, { status: 400 });
  assert.equal((await a.refresh()).status, 401);
  assert.equal((await a.refresh()).status, 410);
  f.reply = () => new Response(null, { status: 503 });
  assert.equal((await b.revoke()).status, 502);
  assert.equal((await b.refresh()).status, 410);
});

for (const action of ["exchange", "refresh"]) {
  test(`disconnect during ${action} waits for and revokes the late grant instead of delivering it`, async t => {
    const f = await fixture(t);
    const a = await f.start();
    await a.approve();
    if (action === "refresh") await a.exchange();
    f.calls.length = 0;
    const started = Promise.withResolvers(), delayed = Promise.withResolvers();
    f.reply = call => {
      if (call.url.endsWith("/revoke")) return new Response(null, { status: 200 });
      started.resolve();
      return delayed.promise;
    };
    const pending = a[action]();
    await started.promise;
    const received = f.received();
    const disconnect = a.revoke();
    await received;
    delayed.resolve(Response.json({ ...token, refresh_token: "late-refresh" }));
    assert.equal((await disconnect).status, 204);
    assert.equal((await pending).status, 410);
    assert.equal((await a.refresh()).status, 410);
    assert.deepEqual(f.calls.map(c => c.form.token ?? c.form.grant_type),
      [action === "refresh" ? "refresh_token" : "authorization_code", "late-refresh"]);
  });
}

test("overlapping refreshes use one rotation and return the remaining lifetime", async t => {
  const f = await fixture(t);
  const a = await f.start();
  await a.approve();
  await a.exchange();
  const started = Promise.withResolvers(), delayed = Promise.withResolvers();
  f.reply = async () => {
    started.resolve();
    await delayed.promise;
    return Response.json({ ...token, refresh_token: "once" });
  };
  const first = a.refresh();
  await started.promise;
  const received = f.received();
  const second = a.refresh();
  await received;
  f.now += 2200;
  delayed.resolve();
  for (const res of await Promise.all([first, second])) assert.equal((await res.json()).expires_in, 597);
  assert.equal(f.calls.length, 2);
  await a.refresh();
  assert.equal(f.calls[2].form.refresh_token, "once");
});

test("an exchange crossing its ten-minute deadline discards and revokes the grant", async t => {
  const f = await fixture(t);
  const a = await f.start();
  await a.approve();
  f.now += 599_000;
  f.reply = () => { f.now += 1000; return Response.json(token); };
  assert.equal((await a.exchange()).status, 410);
  assert.equal((await a.refresh()).status, 410);
  assert.equal(f.calls[1].form.token, token.refresh_token);
});

test("the configured registration is mandatory and callers cannot change it or supply capabilities", async t => {
  const config = { clientId, exchangeUrl, clientSecret: random(), key: random(), database: ":memory:" };
  for (const change of [{ clientId: "5c733ab2-1903-400a-891e-7ba20c09e2a3" }, { clientSecret: "" }, { key: "bad" },
    { exchangeUrl: "http://auth.example.test" }, { exchangeUrl: "https://auth.example.test/?q=1" },
    { exchangeUrl: "https://user@auth.example.test" }, { capabilities: ["anything"] }]) {
    assert.throws(() => createShopExchange({ ...config, ...change }), /configuration/);
  }
  const f = await fixture(t);
  const a = await f.start();
  assert.equal((await f.post("/start", a.params)).status, 409);
  for (const change of [{ client_id: "another" }, { redirect_uri: "https://elsewhere.example.test/callback" },
    { response_type: "token" }, { scope: "email" }, { resource: "https://mcp.shop.com/" },
    { code_challenge_method: "plain" }, { state: "short" }, { capabilities: ["complete_checkout"] }]) {
    assert.equal((await f.post("/start", { ...a.params, state: random(), ...change })).status, 400);
  }
  for (const route of ["/exchange", "/refresh", "/revoke"]) {
    assert.equal((await f.post(route, {})).status, 401);
    assert.equal((await f.post(route, {}, random())).status, 410);
  }
  assert.equal((await f.post("/revoke", { session: a.session }, a.session)).status, 400);
  assert.equal((await f.post("/start", { x: "x".repeat(4096) })).status, 413);
  assert.equal((await a.exchange()).status, 202);
  assert.equal(f.calls.length, 0);
});

test("untrusted, denied, cancelled, and expired browser returns cannot issue tokens", async t => {
  const f = await fixture(t);
  const a = await f.start(), b = await f.start(), c = await f.start();
  const { state } = a.params;
  assert.equal((await f.callback({ state: random(), code: "x" })).status, 410);
  for (const params of [{ state, code: "x" }, { state, code: "x", iss: "https://elsewhere.example.test" },
    { state, code: "x", iss: issuer, error: "access_denied" }]) {
    assert.equal((await f.request("/callback?" + new URLSearchParams(params))).status, 400);
  }
  const query = new URLSearchParams({ state, code: "x", iss: issuer });
  query.append("state", b.params.state);
  assert.equal((await f.request("/callback?" + query)).status, 400);
  const page = await f.callback({ state, error: "access_denied", error_description: "private text" });
  assert.equal(page.status, 200);
  assert.doesNotMatch(await page.text(), /private text/);
  assert.equal((await a.approve()).status, 410);
  assert.equal((await a.exchange()).status, 403);
  assert.equal((await b.revoke()).status, 204);
  assert.equal((await b.approve()).status, 410);
  f.now += 600_000;
  const expired = await c.approve();
  assert.equal(expired.status, 410);
  assert.match(await expired.text(), /return to .*wallet/i);
  assert.equal((await c.exchange()).status, 410);
  assert.equal(f.calls.length, 0);
});

test("a lost reply never results in a second code redemption", async t => {
  const f = await fixture(t);
  const a = await f.start();
  await a.approve();
  f.reply = () => { throw new Error("private"); };
  assert.equal((await a.exchange()).status, 502);
  assert.equal((await a.exchange()).status, 410);
  assert.equal((await a.refresh()).status, 410);
  assert.equal(f.calls.length, 1);
});

test("rate limits bound starts and repeated checks without blocking cancellation", async t => {
  const f = await fixture(t);
  const a = await f.start();
  for (let i = 0; i < 30; i++) assert.equal((await a.exchange()).status, 202);
  assert.equal((await a.exchange()).status, 429);
  for (let i = 1; i < 60; i++) await f.start();
  assert.equal((await f.post("/start", a.params)).status, 429);
  assert.equal((await a.revoke()).status, 204);
  f.now += 60_000;
  assert.equal((await (await f.start()).exchange()).status, 202);
});
