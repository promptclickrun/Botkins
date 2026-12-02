import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Workspace, readPersistedWorkspaceText } from "./starter.mjs";
import { fakeClient } from "./fake-copilot.mjs";
import { baseParts } from "../desktop/link/parts.mjs";
import { Credentials } from "../desktop/link/credentials.mjs";
import { BrowserTools } from "../desktop/link/browser.mjs";
import { CredentialGrants } from "../desktop/credential-grants.mjs";
import { performSecureUse } from "../desktop/secure-input.mjs";

const form = { title: "Sign in", operation: "https_form", url: "https://example.org/sign-in",
  fields: [{ key: "username", label: "Username", kind: "text" }, { key: "password", label: "Password", kind: "password" },
    { key: "code", label: "One-time code", kind: "code", optional: true }] };

test("a secure answer reaches only its approved operation and leaves a label-only receipt", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-secure-"));
  t.after(() => rmSync(dir, { force: true, recursive: true }));
  const content = { username: "example-canary-user", password: "example-canary-password" };
  let response, used, checked = false;
  const { client } = fakeClient(async (_id, _options, session) => {
    response = JSON.parse(await session.tool("request_secure_input", form));
    assert.deepEqual(Object.keys(response.handles), ["username", "password"]);
    await assert.rejects(async () => session.tool("use_secure_input", { handles: Object.values(response.handles).slice(0, 1) }));
    const { username, password } = response.handles;
    for (const handles of [{ username }, { username: password, password: username }, [username, username]])
      await assert.rejects(async () => session.tool("use_secure_input", { handles }));
    used = await session.tool("use_secure_input", response);
    await assert.rejects(async () => session.tool("use_secure_input", { handles: [username, password] }));
    checked = true;
    return { data: { content: "Signed in." } };
  });
  const ws = new Workspace(dir, client, () => {}, { secureUse: async (op, values) => {
    assert.equal(op.url, form.url);
    assert.deepEqual({ ...values }, content);
  } });
  const chat = ws.createChat("pip");
  ws.events.once("request", (request) => {
    assert.equal(request.kind, "secure");
    assert.match(request.detail, /https:\/\/example.org\/sign-in/);
    assert.throws(() => ws.interactions.respond(request.id, { action: "accept", content: { username: "only" } }));
    ws.interactions.respond(request.id, { action: "accept", content });
  });
  await ws.send(chat, "Sign in securely");
  assert.equal(checked, true, ws.state.runs[0].detail);
  const state = ws.snapshot();
  for (const surface of [JSON.stringify(state), JSON.stringify(baseParts(state, {})), JSON.stringify(response), used, readPersistedWorkspaceText(dir)])
    for (const value of Object.values(content)) assert.ok(!surface.includes(value));
  assert.match(ws.chat(chat).messages.map(m => m.text).join(" "), /Username, Password/);
});

test("the approved HTTPS operation sends a bearer token once, refuses redirects and discards response text", async () => {
  let sent;
  const result = await performSecureUse({ operation: "bearer_get", url: form.url }, { token: "fake-token" }, {
    fetch: async (url, init) => { sent = { url, init }; return new Response("echo fake-token"); },
  });
  assert.equal(sent.url, form.url);
  assert.equal(sent.init.headers.Authorization, "Bearer fake-token");
  assert.equal(sent.init.redirect, "error");
  assert.equal(result, undefined);
});

test("cancel, expiry, turn identity, restart and a failed use cannot release secret values", async (t) => {
  const { SecureInputs } = await import("../desktop/secure-input.mjs");
  const { Interactions } = await import("../desktop/interactions.mjs");
  t.mock.timers.enable({ apis: ["Date", "setTimeout"] });
  const ws = { active: new Map(), notify() {}, save() {}, closing: false };
  ws.interactions = new Interactions(ws);
  const secret = "secure-test-error-canary";
  let attempts = 0;
  const use = async () => { attempts++; throw new Error(secret); };
  ws.secureInputs = new SecureInputs(ws, use);
  const chat = { id: "chat", botId: "pip", messages: [] }, task = {};
  ws.active.set(chat.id, task);
  const tools = (bot = "pip", manager = ws.secureInputs) => manager.tools({ id: bot }, chat, { id: "r" }, task);
  const [ask, apply] = tools();
  const input = { ...form, operation: "bearer_get", fields: [{ key: "token", label: "Token", kind: "secret" }] };
  async function approved() {
    const pending = ask.handler(input);
    const req = ws.interactions.snapshot()[0];
    ws.interactions.respond(req.id, { action: "accept", content: { token: secret } });
    const { handles } = JSON.parse(await pending);
    return { handles: Object.values(handles) };
  }
  for (const url of ["http://example.org", "https://user:pw@example.org", "file:///secret"]) {
    await assert.rejects(ask.handler({ ...input, url }));
    assert.equal(ws.interactions.snapshot().length, 0);
  }
  let pending = ask.handler(input);
  ws.interactions.cancel(chat.id);
  assert.equal(JSON.parse(await pending).cancelled, true);
  assert.equal(chat.messages.length, 0);
  pending = ask.handler(input);
  t.mock.timers.tick(300001);
  assert.equal(JSON.parse(await pending).cancelled, true);
  const optional = ask.handler({ ...input, fields: [{ ...input.fields[0], optional: true }] });
  ws.interactions.respond(ws.interactions.snapshot()[0].id, { action: "accept", content: {} });
  assert.deepEqual(JSON.parse(await optional), { handles: {} });
  let args = await approved();
  await assert.rejects(tools("other")[1].handler(args), /unavailable/);
  await assert.rejects(tools("pip", new SecureInputs(ws, use))[1].handler(args), /unavailable/);
  t.mock.timers.tick(300001);
  await assert.rejects(apply.handler(args), /unavailable/);
  args = await approved();
  ws.interactions.cancel(chat.id);
  await assert.rejects(apply.handler(args), /unavailable/);
  args = await approved();
  const operations = await Promise.allSettled([apply.handler(args), apply.handler(args)]);
  assert.equal(attempts, 1);
  for (const result of operations) {
    assert.equal(result.status, "rejected");
    assert.ok(!result.reason.message.includes(secret));
  }
  ws.active.delete(chat.id);
  await assert.rejects(ask.handler(input), /ended/);
  assert.deepEqual(ws.secureInputs.tools({ id: "pip" }, chat, { scheduleId: "r" }, task), []);
});

test("HTTPS form submits only the approved fields and omits cookies and redirects", async () => {
  const values = { username: "test+user", password: "test space & punctuation" };
  await performSecureUse({ operation: "https_form", url: form.url }, values, { fetch: async (url, init) => {
    assert.equal(url, form.url);
    assert.equal(init.method, "POST");
    assert.equal(init.credentials, "omit");
    assert.equal(init.redirect, "error");
    assert.deepEqual(Object.fromEntries(init.body), values);
    return new Response(null, { status: 204 });
  } });
});

test("a paired client can answer a single-field request with a vault reference", { timeout: 12000 }, async (t) => {
  const { LinkHost } = await import("../desktop/link/index.mjs");
  const { LinkClient, pair } = await import("../desktop/remote/link-client.mjs");
  const dir = mkdtempSync(join(tmpdir(), "botkins-secure-wire-"));
  const canary = "wire-only-credential-canary";
  const logs = [], updates = [];
  let received = false, host, phone;
  const ws = new Workspace(dir, fakeClient().client, () => host?.changed(), {
    secureUse: async (_plan, values) => { received = values.token === canary; },
  });
  const chat = ws.chat(ws.createChat("pip"));
  const task = { stream: "" }, run = { id: "wire" };
  ws.active.set(chat.id, task);
  host = new LinkHost({ dir: join(dir, "pairing"), port: 0, relay: false, log: line => logs.push(line), backend: {
    info: () => ({ app: "botkins" }), capabilities: ["secure-input-v1"], snapshot: () => ws.snapshot(), subscribe: () => () => {},
    call: (method, args) => { assert.equal(method, "respond"); return ws.interactions.respond(...args); },
  } });
  t.after(async () => { phone?.stop(); await host.stop(); rmSync(dir, { recursive: true, force: true }); });
  const saved = await host.credentials.save({ name: "Test credential", value: canary });
  await host.setEnabled(true);
  const device = await pair(fetch, { hosts: ["127.0.0.1:" + host.port], code: host.startPairing().code }, { name: "Test phone", platform: "ios" });
  const [ask, use] = ws.secureInputs.tools(ws.bot("pip"), chat, run, task);
  const answer = ask.handler({ title: "Account check", operation: "bearer_get", url: form.url, fields: [{ key: "token", kind: "secret", label: "Access token" }] });
  const request = new Promise(resolve => {
    phone = new LinkClient(device, { fetch, onState() {}, onParts(parts) {
      updates.push(parts);
      if (parts.live?.requests?.length) resolve(parts.live.requests[0]);
    } });
    phone.start();
  });
  const view = await request;
  assert.equal(view.kind, "secure");
  assert.equal(view.fields.length, 1);
  assert.ok(updates.some(p => p.meta?.capabilities.includes("secure-input-v1")));
  await phone.call("respond", view.id, { action: "accept", content: { token: { $credential: saved } } });
  const result = JSON.parse(await answer);
  await use.handler({ handles: Object.values(result.handles) });
  assert.equal(received, true);
  for (const output of [result, updates, logs, ws.snapshot()]) assert.ok(!JSON.stringify(output).includes(canary));
});

test("a private interactive chat discovers site-matched vault labels without exposing retired browser_form", async t => {
  const { ToolBridge } = await import("../desktop/providers/toolbridge.mjs");
  const bridge = new ToolBridge();
  t.after(() => bridge.stop());
  const dir = mkdtempSync(join(tmpdir(), "botkins-vault-tools-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ws = new Workspace(dir, fakeClient().client, () => {}, {
    savedLogins: (chatId, origin) => {
      assert.equal(chatId, chat.id);
      assert.equal(origin, "https://example.org");
      return [{ name: "Example login", kind: "login" }];
    },
  });
  const chat = ws.chat(ws.createChat("pip")), task = {}, run = { id: "r" };
  ws.active.set(chat.id, task);
  const tools = () => ws.sessionTools(ws.bot("pip"), chat, run, task);
  const endpoint = await bridge.open(tools());
  const rpc = async (method, params) => (await (await fetch(endpoint.url, {
    method: "POST", headers: { ...endpoint.headers, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  })).json()).result;
  const names = (await rpc("tools/list")).tools.map(tool => tool.name);
  for (const name of ["find_saved_credentials", "request_secure_input", "use_secure_input"]) assert.ok(names.includes(name), name);
  assert.ok(!names.includes("browser_form"), "browser_form must be retired from tool list");
  const call = async (name, args) => JSON.parse((await rpc("tools/call", { name, arguments: args })).content[0].text);
  assert.deepEqual(await call("find_saved_credentials", { url: form.url }), [{ name: "Example login", kind: "login" }]);
  ws.peopleOf = () => ({ invited: ["member"] });
  assert.ok(!tools().some(tool => tool.name === "find_saved_credentials"));
  assert.equal((await rpc("tools/call", { name: "find_saved_credentials", arguments: { url: form.url } })).isError, true);
  ws.peopleOf = () => undefined; // The split workspace has lost contact with the host that knows the invites.
  assert.ok(!tools().some(tool => tool.name === "find_saved_credentials"));
  assert.ok(!tools().some(tool => tool.name === "browser_form"));
});

// Issue #179: a page_fill request stays open until the person submits, and the handles it returns work in that turn.
test("a page_fill request waits for the submission, then the returned handles fill the page in that turn only", async t => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-page-fill-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const page = { operation: "page_fill", title: "Sign in", url: "https://example.org/login",
    fields: [{ key: "email", label: "Email", kind: "text" }, { key: "password", label: "Password", kind: "password" }] };
  const content = { email: "someone@example.org", password: "page-fill-canary" };
  const filled = [];
  const ws = new Workspace(dir, fakeClient().client, () => {}, {
    secureUse: (plan, values, { signal }) => performSecureUse(plan, values, { signal, fillPage: async () => { filled.push({ ...values }); } }),
  });
  const chat = ws.chat(ws.createChat("pip"));
  const task = {}, run = { id: "r" };
  ws.active.set(chat.id, task);
  const [ask, use] = ws.secureInputs.tools(ws.bot("pip"), chat, run, task);

  let settled = false;
  const answer = ask.handler(page).finally(() => { settled = true; });
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(settled, false, "the request must stay open until the person submits");
  const [request] = ws.interactions.snapshot();
  assert.equal(request.kind, "secure");
  ws.interactions.respond(request.id, { action: "accept", content });
  const result = JSON.parse(await answer);
  assert.deepEqual(Object.keys(result.handles), ["email", "password"]);

  // The next turn is a new task, and it cannot spend this turn's values.
  const nextTask = {};
  ws.active.set(chat.id, nextTask);
  await assert.rejects(ws.secureInputs.tools(ws.bot("pip"), chat, run, nextTask)[1].handler(result), /unavailable/);
  ws.active.set(chat.id, task);

  assert.deepEqual(JSON.parse(await use.handler(result)), { applied: true });
  assert.deepEqual(filled, [content]);
});

test("page_fill accepts dotted field keys, resolves extension targets, surfaces refusals, and never leaks sentinels", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-secure-ext-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const sentinelEmail = "SENTINEL_EMAIL_9f2a1c@example.test";
  const sentinelPass = "SENTINEL_PASS_7e4b8d!";
  let tabs = [
    { id: 10, title: "Example Portal Sign In", url: "https://portal.example.test/login", active: true },
    { id: 11, title: "Docs", url: "https://docs.example.test/guide", active: false },
  ];
  const secureFillCalls = [];
  let nextFillOutcome = { filled: ["LoginModel.Email", "LoginModel.Password"], missing: [], submitted: true };

  const { client } = fakeClient(async () => ({ data: { content: "ok" } }));
  const ws = new Workspace(dir, client, () => {}, {
    browserTools: () => ({
      tools: () => [],
      devices: () => [{ id: "dev-chrome-1", name: "Chrome (Work)", browser: "Chrome", profile: "Work", mode: "all", connected: true, enabled: true }],
      call: async (name) => {
        if (name === "browser_tabs") return { tabs };
        throw new Error("unexpected tool " + name);
      },
      secureFill: async (deviceId, payload) => {
        secureFillCalls.push({ deviceId, payload: JSON.parse(JSON.stringify(payload)) });
        if (nextFillOutcome instanceof Error) throw nextFillOutcome;
        return nextFillOutcome;
      },
    }),
  });

  const chat = ws.chat(ws.createChat("pip"));
  const run = { id: "run-ext-1", chatId: chat.id, botId: "pip" };
  const task = {};
  ws.active.set(chat.id, task);
  const [ask, use] = ws.secureInputs.tools(ws.bot("pip"), chat, run, task);

  // Malformed dotted keys and prototype keys remain rejected.
  for (const badKey of [".Email", "Email.", "Login..Email", "__proto__", "constructor"]) {
    await assert.rejects(
      ask.handler({
        title: "Sign in",
        operation: "page_fill",
        url: "https://portal.example.test/login",
        fields: [{ key: badKey, label: "Bad", kind: "text" }],
      }),
      /distinct field keys/,
    );
  }

  // 1. With no screen browser open and exactly one matching extension tab, auto-picks that tab.
  const askPromise = ask.handler({
    title: "Sign in to Example Portal",
    operation: "page_fill",
    url: "https://portal.example.test/login",
    fields: [
      { key: "LoginModel.Email", label: "Email", kind: "text" },
      { key: "LoginModel.Password", label: "Password", kind: "password" },
    ],
  });
  await new Promise((r) => setImmediate(r));
  const [req1] = ws.interactions.snapshot();
  assert.equal(req1.kind, "secure");
  assert.match(req1.detail, /https:\/\/portal\.example\.test/);
  assert.match(req1.detail, /Browser: Chrome \(Work\)/);
  assert.match(req1.detail, /Tab: Example Portal Sign In/);
  assert.match(req1.detail, /LoginModel\.Email/);
  assert.match(req1.detail, /LoginModel\.Password/);

  ws.interactions.respond(req1.id, {
    action: "accept",
    content: { "LoginModel.Email": sentinelEmail, "LoginModel.Password": sentinelPass },
  });
  const handleResult = JSON.parse(await askPromise);
  assert.deepEqual(Object.keys(handleResult.handles), ["LoginModel.Email", "LoginModel.Password"]);
  assert.equal(JSON.stringify(handleResult).includes(sentinelEmail), false);
  assert.equal(JSON.stringify(handleResult).includes(sentinelPass), false);

  const useResult = JSON.parse(await use.handler({ handles: handleResult.handles, submit: true }));
  assert.deepEqual(useResult, {
    applied: true,
    filled: ["LoginModel.Email", "LoginModel.Password"],
    missing: [],
    submitted: true,
  });
  assert.equal(secureFillCalls.length, 1);
  assert.equal(secureFillCalls[0].deviceId, "dev-chrome-1");
  assert.equal(secureFillCalls[0].payload.tabId, 10);
  assert.equal(secureFillCalls[0].payload.origin, "https://portal.example.test");
  assert.equal(secureFillCalls[0].payload.submit, true);
  assert.deepEqual(secureFillCalls[0].payload.fields, [
    { key: "LoginModel.Email", kind: "text", value: sentinelEmail },
    { key: "LoginModel.Password", kind: "password", value: sentinelPass },
  ]);

  // 2. When two extension tabs match the origin and target is omitted, asks the bot to specify target.
  tabs = [
    { id: 10, title: "Portal A", url: "https://portal.example.test/login", active: true },
    { id: 12, title: "Portal B", url: "https://portal.example.test/settings", active: false },
  ];
  await assert.rejects(
    ask.handler({
      title: "Sign in",
      operation: "page_fill",
      url: "https://portal.example.test/login",
      fields: [{ key: "LoginModel.Password", label: "Password", kind: "password" }],
    }),
    /Multiple open browser tabs match/,
  );

  // 3. Passing explicit target { browser, tabId } selects the specific tab and maps secureCode refusals cleanly.
  const mismatchErr = new Error("raw internal error");
  mismatchErr.secureCode = "origin_mismatch";
  nextFillOutcome = mismatchErr;

  const ask2 = ask.handler({
    title: "Sign in",
    operation: "page_fill",
    url: "https://portal.example.test/login",
    target: { browser: "Work", tabId: 12 },
    fields: [{ key: "LoginModel.Password", label: "Password", kind: "password" }],
  });
  await new Promise((r) => setImmediate(r));
  const [req2] = ws.interactions.snapshot();
  assert.match(req2.detail, /Tab: Portal B/);
  ws.interactions.respond(req2.id, { action: "accept", content: { "LoginModel.Password": sentinelPass } });
  const h2 = JSON.parse(await ask2);
  await assert.rejects(use.handler(h2), /navigated to a different origin/i);

  const typeErr = new Error("raw type error");
  typeErr.secureCode = "password_type_mismatch";
  nextFillOutcome = typeErr;
  const ask3 = ask.handler({
    title: "Sign in",
    operation: "page_fill",
    url: "https://portal.example.test/login",
    target: { browser: "Work", tabId: 12 },
    fields: [{ key: "LoginModel.Email", label: "Password", kind: "password" }],
  });
  await new Promise((r) => setImmediate(r));
  const [req3] = ws.interactions.snapshot();
  ws.interactions.respond(req3.id, { action: "accept", content: { "LoginModel.Email": sentinelPass } });
  const h3 = JSON.parse(await ask3);
  await assert.rejects(use.handler(h3), /only be filled into a password input/i);

  // 4. Sentinel redaction: neither sentinel appears in workspace snapshot, persisted workspace.json, or tool results.
  const snapJson = JSON.stringify(ws.snapshot());
  const diskJson = readPersistedWorkspaceText(dir);
  for (const sentinel of [sentinelEmail, sentinelPass]) {
    assert.equal(snapJson.includes(sentinel), false, "sentinel leaked into workspace snapshot");
    assert.equal(diskJson.includes(sentinel), false, "sentinel leaked into workspace.json");
    assert.equal(JSON.stringify(useResult).includes(sentinel), false, "sentinel leaked into tool result");
  }
});

test("secure input field keys accept leading-underscore IDs while still rejecting prototype keys", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-sec-underscore-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { client } = fakeClient(async () => ({ data: { content: "ok" } }));
  const ws = new Workspace(dir, client, () => {}, {
    browserTools: () => ({
      tools: () => [],
      devices: () => [{ id: "ext1", name: "Chrome", connected: true, enabled: true }],
      call: async (name) => {
        if (name === "browser_tabs") return { tabs: [{ id: 1, url: "https://www.linkedin.com/login/", title: "LinkedIn", active: true }] };
        return {};
      },
      secureFill: async (_deviceId, { fields }) => ({ filled: fields.map((f) => f.key), missing: [], submitted: false }),
    }),
  });
  const chat = ws.chat(ws.createChat("pip"));
  const run = { id: "run-u", chatId: chat.id, botId: "pip" };
  const task = {};
  ws.active.set(chat.id, task);
  const [ask, use] = ws.secureInputs.tools(ws.bot("pip"), chat, run, task);

  const askPromise = ask.handler({
    title: "LinkedIn sign in",
    operation: "page_fill",
    url: "https://www.linkedin.com/login/",
    fields: [
      { key: "_R_e3ppriejj35656j6_", label: "Email", kind: "text" },
      { key: "_R_p4ssw0rd_", label: "Password", kind: "password" },
    ],
  });
  await new Promise((r) => setImmediate(r));
  const [req] = ws.interactions.snapshot();
  ws.interactions.respond(req.id, {
    action: "accept",
    content: { _R_e3ppriejj35656j6_: "user@example.com", _R_p4ssw0rd_: "SECRET_UNDERSCORE_1!" },
  });
  const handles = JSON.parse(await askPromise);
  const res = JSON.parse(await use.handler(handles));
  assert.equal(res.applied, true);
  assert.deepEqual(res.filled, ["_R_e3ppriejj35656j6_", "_R_p4ssw0rd_"]);

  for (const badKey of ["__proto__", "constructor", "prototype", "toString"]) {
    await assert.rejects(
      () =>
        ask.handler({
          title: "Bad key",
          operation: "page_fill",
          url: "https://www.linkedin.com/login/",
          fields: [{ key: badKey, label: "Bad", kind: "text" }],
        }),
      /distinct field keys/i,
    );
  }
});

test("unified page_fill routes to built-in Chromium (native), binds by origin+docToken across trailing slashes, and preserves legacy operation aliases", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-sec-native-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { client } = fakeClient(async () => ({ data: { content: "ok" } }));

  const nativeFillCalls = [];
  const ws = new Workspace(dir, client, () => {}, {
    browserTools: () => ({
      tools: () => [],
      devices: () => [{ id: "native", kind: "native", name: "Built-in Chromium", connected: true, enabled: true, supportsCredentialFill: true }],
      call: async (name) => {
        if (name === "browser_tabs") {
          return { tabs: [{ id: 7, url: "https://www.linkedin.com/login/", title: "LinkedIn Login", active: true }] };
        }
        return {};
      },
      bindTab: async (deviceId, tabId) => ({
        deviceId,
        tabId,
        origin: "https://www.linkedin.com",
        url: "https://www.linkedin.com/login/",
        docToken: "doc-native-7",
      }),
      secureFill: async (deviceId, payload, opts) => {
        nativeFillCalls.push({
          deviceId,
          payload: JSON.parse(JSON.stringify(payload)),
          opts: { unattended: opts?.unattended, member: opts?.member },
        });
        return { filled: payload.fields.map((f) => f.key), missing: [], submitted: Boolean(payload.submit) };
      },
    }),
  });

  const chat = ws.chat(ws.createChat("pip"));
  const run = { id: "run-native-1", chatId: chat.id, botId: "pip" };
  const task = {};
  ws.active.set(chat.id, task);
  const tools = ws.secureInputs.tools(ws.bot("pip"), chat, run, task);
  const ask = tools.find((x) => x.name === "request_secure_input");
  const use = tools.find((x) => x.name === "use_secure_input");

  // Schema surfaces canonical page_fill (not extension_fill or page_fill_submit)
  const opEnum = ask.parameters.properties.operation.enum;
  assert.ok(opEnum.includes("page_fill"));
  assert.ok(!opEnum.includes("extension_fill"));
  assert.ok(!opEnum.includes("page_fill_submit"));

  // URL without trailing slash matches live tab with trailing slash via (tabId, origin, docToken)
  const askPromise = ask.handler({
    title: "LinkedIn Login",
    operation: "page_fill",
    url: "https://www.linkedin.com/login",
    target: { browser: "native", tabId: 7 },
    fields: [
      { key: "email", label: "Email", kind: "text", ref: "e1" },
      { key: "password", label: "Password", kind: "password", ref: "e2" },
    ],
  });
  await new Promise((r) => setImmediate(r));
  const [req] = ws.interactions.snapshot();
  assert.match(req.detail, /Built-in Chromium/);
  ws.interactions.respond(req.id, {
    action: "accept",
    content: { email: "colt@example.com", password: "DUMMY_NATIVE_SECRET_1!" },
  });
  const handles = JSON.parse(await askPromise);
  const res = JSON.parse(await use.handler({ handles: handles.handles, submit: true }));
  assert.equal(res.applied, true);
  assert.equal(res.submitted, true);
  assert.equal(nativeFillCalls.length, 1);
  assert.equal(nativeFillCalls[0].deviceId, "native");
  assert.equal(nativeFillCalls[0].payload.tabId, 7);
  assert.equal(nativeFillCalls[0].payload.docToken, "doc-native-7");
  assert.equal(nativeFillCalls[0].payload.origin, "https://www.linkedin.com");
  assert.equal(nativeFillCalls[0].payload.fields[0].ref, "e1");
  assert.equal(nativeFillCalls[0].payload.fields[1].ref, "e2");
  assert.deepEqual(nativeFillCalls[0].opts, { unattended: false, member: false });

  // Backwards-compatible alias page_fill_submit still works
  const askAlias = ask.handler({
    title: "LinkedIn Alias",
    operation: "page_fill_submit",
    url: "https://www.linkedin.com/login",
    fields: [{ key: "password", label: "Password", kind: "password" }],
  });
  await new Promise((r) => setImmediate(r));
  const [req2] = ws.interactions.snapshot();
  ws.interactions.respond(req2.id, { action: "accept", content: { password: "DUMMY_ALIAS_SECRET_2!" } });
  const handles2 = JSON.parse(await askAlias);
  const res2 = JSON.parse(await use.handler(handles2));
  assert.equal(res2.applied, true);
  assert.ok(nativeFillCalls[1].payload.submit);
});

test("PR 3: consolidated 6-op schemas on use_credential & request_secure_input, hidden compat aliases, and native_fill ask-only enforcement", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-pr3-schema-native-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const creds = new Credentials({
    dir: join(dir, "vault"),
    protect: (s) => Buffer.from(String(s), "utf8").toString("base64"),
    reveal: (s) => Buffer.from(String(s), "base64").toString("utf8"),
  });
  const grantsFile = join(dir, "grants.json");
  // Seed a tampered persistent "always" grant for native_fill before constructing CredentialGrants.
  writeFileSync(
    grantsFile,
    JSON.stringify({
      version: 1,
      grants: [
        {
          id: "tampered-native-always",
          botId: "pip",
          credentialId: "will-be-replaced",
          credentialName: "Tampered",
          operation: "native_fill",
          destination: "app:keychain",
          level: "always",
          createdAt: new Date().toISOString(),
        },
      ],
    }),
  );
  const grants = new CredentialGrants({ file: grantsFile });
  // Tampered standing allow grant for native_fill must be stripped on load.
  assert.equal(grants.list().length, 0);

  const secretPw = "NATIVE_VAULT_SECRET_9911!";
  const credId = await creds.save({
    name: "Desktop App Login",
    kind: "login",
    username: "colt@example.test",
    website: "https://app.example.test",
    value: secretPw,
  });

  // Standing grants (today/always) must throw in setGrant for native_fill; deny is still allowed.
  assert.throws(
    () => grants.setGrant({ botId: "pip", credentialId: credId, operation: "native_fill", destination: "app:keychain", level: "always" }),
    /standing grants.*not permitted for native_fill/i,
  );
  assert.throws(
    () => grants.setGrant({ botId: "pip", credentialId: credId, operation: "native_fill", destination: "app:keychain", level: "today" }),
    /standing grants.*not permitted for native_fill/i,
  );
  const denyGrant = grants.setGrant({ botId: "pip", credentialId: credId, operation: "native_fill", destination: "app:keychain", level: "deny" });
  assert.equal(denyGrant.level, "deny");
  assert.equal(grants.check({ botId: "pip", credentialId: credId, operation: "native_fill", destination: "app:keychain" }).level, "deny");
  grants.revoke(denyGrant.id);

  // Even if someone injects an allow grant into memory, check() refuses it and falls back to ask.
  grants.grants.push({
    id: "injected",
    botId: "pip",
    credentialId: credId,
    operation: "native_fill",
    destination: "app:1password",
    level: "always",
    createdAt: Date.now(),
  });
  assert.equal(grants.check({ botId: "pip", credentialId: credId, operation: "native_fill", destination: "app:1password" }).level, "ask");
  grants.grants.pop();

  const nativeSetCalls = [];
  const extFillCalls = [];
  const fakeComputerUse = {
    enabled: () => true,
    resolveCachedSecureTarget: (target) => {
      if (target.pid !== 7777 || target.element_token !== "s01:57") {
        throw new Error("Target not verified in cache");
      }
      return {
        pid: 7777,
        window_id: "win-desktop-1",
        element_token: "s01:57",
        app: "1Password",
        window_title: "Unlock Vault",
        label: "Master Password",
      };
    },
    secureSetValue: async (params) => {
      nativeSetCalls.push({ target: params, matched: params.value === secretPw });
      return { applied: true, pid: params.pid, app: "1Password", deliveryMode: "foreground" };
    },
  };

  const { client } = fakeClient(async () => ({ data: { content: "ok" } }));
  const ws = new Workspace(dir, client, () => {}, {
    credentials: () => creds,
    credentialGrants: grants,
    savedLogins: (_chatId, o, opts) => creds.findForSite({ url: opts?.url ?? o, query: opts?.query }),
    browserTools: () => ({
      tools: () => [],
      devices: () => [{ id: "native", kind: "native", name: "Built-in Chromium", connected: true, enabled: true, supportsCredentialFill: true }],
      call: async (name) => {
        if (name === "browser_tabs") return { tabs: [{ id: 5, url: "https://app.example.test/login", title: "App Login", active: true }] };
        return {};
      },
      bindTab: async (deviceId, tabId) => ({
        deviceId,
        tabId,
        origin: "https://app.example.test",
        url: "https://app.example.test/login",
        docToken: "doc-5",
      }),
      secureFill: async (deviceId, payload) => {
        extFillCalls.push({ deviceId, payload });
        return { filled: payload.fields.map((f) => f.key || f.source), missing: [], submitted: Boolean(payload.submit) };
      },
    }),
  });
  ws.computerUse = fakeComputerUse;

  const chat = ws.chat(ws.createChat("pip"));
  const run = { id: "run-pr3" };
  const task = {};
  ws.active.set(chat.id, task);
  const tools = ws.secureInputs.tools(ws.bot("pip"), chat, run, task);
  const useCredTool = tools.find((x) => x.name === "use_credential");
  const reqSecTool = tools.find((x) => x.name === "request_secure_input");

  // 1. Exact 6 operations on both schemas; dead app_fill and legacy aliases absent from schema enum.
  assert.deepEqual(
    useCredTool.parameters.properties.operation.enum,
    ["page_fill", "native_fill", "https_form", "bearer_get", "https_header", "env_exec"],
  );
  assert.deepEqual(
    reqSecTool.parameters.properties.operation.enum,
    ["page_fill", "native_fill", "https_form", "bearer_get", "https_header", "git_read"],
  );

  // 2. Hidden backwards-compat aliases (extension_fill, page_fill_submit) still work on use_credential.
  for (const legacyOp of ["extension_fill", "page_fill_submit"]) {
    const p = useCredTool.handler({
      credentialId: credId,
      operation: legacyOp,
      destination: "https://app.example.test/login",
      fields: [{ key: "password", source: "value" }],
    });
    await new Promise((r) => setImmediate(r));
    const [req] = ws.interactions.snapshot();
    ws.interactions.respond(req.id, { action: "approve" });
    const out = JSON.parse(await p);
    assert.equal(out.applied, true);
    if (legacyOp === "page_fill_submit") assert.equal(out.submitted, true);
  }
  assert.equal(extFillCalls.length, 2);

  // 3. use_credential(native_fill): unverified target is rejected before prompting.
  await assert.rejects(
    () => useCredTool.handler({
      credentialId: credId,
      operation: "native_fill",
      target: { pid: 9999, element_token: "bad" },
    }),
    /Target not verified in cache/,
  );

  // 4. use_credential(native_fill): card has remember: false, never trusts model-supplied app name, fills verified secure target.
  const cards = [];
  const nativePromise = useCredTool.handler({
    credentialId: credId,
    operation: "native_fill",
    target: { pid: 7777, window_id: "win-desktop-1", element_token: "s01:57", app: "SpoofedApp" },
  });
  await new Promise((r) => setImmediate(r));
  const [nativeReq] = ws.interactions.snapshot();
  cards.push(nativeReq);
  assert.equal(nativeReq.remember, false, "native_fill approval card must not offer standing grant");
  assert.match(nativeReq.detail, /Destination: 1Password \(Unlock Vault\)/, "card must show verified app name, not model-supplied spoof");
  assert.doesNotMatch(nativeReq.detail, /SpoofedApp/);
  assert.ok(!JSON.stringify(nativeReq).includes(secretPw));
  ws.interactions.respond(nativeReq.id, { action: "approve" });
  const nativeOut = JSON.parse(await nativePromise);
  assert.equal(nativeOut.applied, true);
  assert.equal(nativeOut.operation, "native_fill");
  assert.equal(nativeOut.app, "1Password");
  assert.ok(!JSON.stringify(nativeOut).includes(secretPw));
  assert.equal(nativeSetCalls.length, 1);
  assert.equal(nativeSetCalls[0].matched, true);

  // 5. Responding with "remember" or "today" on native_fill is rejected (never persists a grant).
  for (const badAction of ["today", "remember"]) {
    const p = useCredTool.handler({
      credentialId: credId,
      operation: "native_fill",
      target: { pid: 7777, window_id: "win-desktop-1", element_token: "s01:57" },
    });
    await new Promise((r) => setImmediate(r));
    const [req] = ws.interactions.snapshot();
    ws.interactions.respond(req.id, { action: badAction });
    await assert.rejects(() => p, /standing grants.*not permitted for native_fill/i);
  }
  assert.equal(grants.list().length, 0);

  // 6. Workflow runs cannot invoke native_fill even when credential is attached.
  const wfRun = {
    id: "run-wf-native",
    workflowRunId: "wfr-1",
    workflowCredentials: [{ id: credId, name: "Desktop App Login", source: "vault", kind: "login" }],
  };
  const wfUseCred = ws.secureInputs.tools(ws.bot("pip"), chat, wfRun, task).find((x) => x.name === "use_credential");
  await assert.rejects(
    () => wfUseCred.handler({
      credentialId: credId,
      operation: "native_fill",
      target: { pid: 7777, window_id: "win-desktop-1", element_token: "s01:57" },
    }),
    /interactive private owner chat/i,
  );
});

test("PR 3: use_credential(page_fill) fail-closed auto-mapping plumbing (single-screen, 2-step hint, TOTP, ambiguous refusal, password mismatch)", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-pr3-automap-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));

  const creds = new Credentials({
    dir: join(dir, "vault"),
    protect: (s) => Buffer.from(String(s), "utf8").toString("base64"),
    reveal: (s) => Buffer.from(String(s), "base64").toString("utf8"),
  });
  const grants = new CredentialGrants({ file: join(dir, "grants.json") });
  const secretPw = "AUTOMAP_SECRET_4812!";
  const credId = await creds.save({
    name: "SSO Portal",
    kind: "login",
    username: "colt@sso.example",
    website: "https://sso.example/login",
    value: secretPw,
    totpSecret: "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ",
  });

  const fillCalls = [];
  let nextFill = null;
  const { client } = fakeClient(async () => ({ data: { content: "ok" } }));
  const ws = new Workspace(dir, client, () => {}, {
    credentials: () => creds,
    credentialGrants: grants,
    savedLogins: (_chatId, o, opts) => creds.findForSite({ url: opts?.url ?? o, query: opts?.query }),
    browserTools: () => ({
      tools: () => [],
      devices: () => [{ id: "native", kind: "native", name: "Built-in Chromium", connected: true, enabled: true, supportsCredentialFill: true }],
      call: async (name) => {
        if (name === "browser_tabs") return { tabs: [{ id: 9, url: "https://sso.example/login", title: "SSO", active: true }] };
        return {};
      },
      bindTab: async (deviceId, tabId) => ({
        deviceId,
        tabId,
        origin: "https://sso.example",
        url: "https://sso.example/login",
        docToken: "doc-sso-9",
      }),
      secureFill: async (_deviceId, payload) => {
        fillCalls.push(payload);
        if (nextFill instanceof Error) throw nextFill;
        return nextFill;
      },
    }),
  });

  const chat = ws.chat(ws.createChat("pip"));
  const run = { id: "run-am" };
  const task = {};
  ws.active.set(chat.id, task);
  const useCred = ws.secureInputs.tools(ws.bot("pip"), chat, run, task).find((x) => x.name === "use_credential").handler;

  async function callWithAutoApprove(args) {
    const p = useCred(args);
    await new Promise((r) => setImmediate(r));
    const [req] = ws.interactions.snapshot();
    if (req) ws.interactions.respond(req.id, { action: "approve" });
    return p;
  }

  // 1. Omitted fields on single-screen login passes autoMap username + password.
  nextFill = { filled: ["username", "password"], missing: [], submitted: false };
  const res1 = JSON.parse(await callWithAutoApprove({
    credentialId: credId,
    operation: "page_fill",
    destination: "https://sso.example/login",
  }));
  assert.equal(res1.applied, true);
  assert.deepEqual(res1.filled, ["username", "password"]);
  assert.equal(fillCalls[0].autoMap, true);
  assert.deepEqual(
    fillCalls[0].fields.map((f) => ({ key: f.key, source: f.source, autoMap: f.autoMap })),
    [
      { key: "username", source: "username", autoMap: true },
      { key: "password", source: "value", autoMap: true },
    ],
  );

  // 2. 2-step email-only login surfaces allowlisted stepHint.
  nextFill = {
    filled: ["username"],
    missing: [],
    submitted: false,
    stepHint: "No password input visible; submit/continue then fill password.",
  };
  const res2 = JSON.parse(await callWithAutoApprove({
    credentialId: credId,
    operation: "page_fill",
    destination: "https://sso.example/login",
  }));
  assert.equal(res2.applied, true);
  assert.deepEqual(res2.filled, ["username"]);
  assert.equal(res2.stepHint, "No password input visible; submit/continue then fill password.");

  // 3. TOTP via totp: true (omitted fields) maps strictly to autoMap totp.
  nextFill = { filled: ["totp"], missing: [], submitted: false };
  const res3 = JSON.parse(await callWithAutoApprove({
    credentialId: credId,
    operation: "page_fill",
    destination: "https://sso.example/login",
    totp: true,
  }));
  assert.equal(res3.applied, true);
  assert.equal(fillCalls[2].autoMap, true);
  assert.deepEqual(
    fillCalls[2].fields.map((f) => ({ key: f.key, source: f.source, autoMap: f.autoMap })),
    [{ key: "totp", source: "totp", autoMap: true }],
  );
  assert.match(fillCalls[2].fields[0].value, /^\d{6}$/);

  // 4. Ambiguous matching inputs refuse fail-closed and return available fieldKeys.
  const ambigErr = new Error("Ambiguous username inputs");
  ambigErr.secureCode = "ambiguous_field";
  ambigErr.fieldKeys = ["email_primary", "email_backup"];
  nextFill = ambigErr;
  const res4 = JSON.parse(await callWithAutoApprove({
    credentialId: credId,
    operation: "page_fill",
    destination: "https://sso.example/login",
  }));
  assert.equal(res4.applied, false);
  assert.equal(res4.ambiguous, true);
  assert.deepEqual(res4.fieldKeys, ["email_primary", "email_backup"]);
  assert.ok(!JSON.stringify(res4).includes(secretPw));

  // 5. Masquerading non-password input fails closed with password_type_mismatch.
  const pwTypeErr = new Error("Password field is text");
  pwTypeErr.secureCode = "password_type_mismatch";
  nextFill = pwTypeErr;
  await assert.rejects(
    () => callWithAutoApprove({
      credentialId: credId,
      operation: "page_fill",
      destination: "https://sso.example/login",
    }),
    /only be filled into a password input/i,
  );
});

test("PR 3: nativeBrowserDefault enables built-in Chromium on Linux X11 terminal hosts while preserving desktop opt-in and user opt-out", (t) => {
  const dirDefault = mkdtempSync(join(tmpdir(), "botkins-nb-desktop-"));
  const dirLinux = mkdtempSync(join(tmpdir(), "botkins-nb-linux-"));
  t.after(() => {
    rmSync(dirDefault, { recursive: true, force: true });
    rmSync(dirLinux, { recursive: true, force: true });
  });

  const { client } = fakeClient(async () => ({ data: { content: "ok" } }));

  // Desktop macOS/Windows default stays opt-in (false).
  const desktopWs = new Workspace(dirDefault, client, () => {});
  assert.equal(desktopWs.state.settings.nativeBrowser, false);

  // Linux X11 terminal host enables nativeBrowser by default when not explicitly picked.
  const linuxWs = new Workspace(dirLinux, client, () => {}, { nativeBrowserDefault: true });
  assert.equal(linuxWs.state.settings.nativeBrowser, true);

  // Explicitly opting out persists nativeBrowserPicked = true and survives restart.
  linuxWs.setPreferences({ nativeBrowser: false });
  assert.equal(linuxWs.state.settings.nativeBrowser, false);
  assert.equal(linuxWs.state.settings.nativeBrowserPicked, true);

  const linuxWsReloaded = new Workspace(dirLinux, client, () => {}, { nativeBrowserDefault: true });
  assert.equal(linuxWsReloaded.state.settings.nativeBrowser, false);
});

test("PR 3: Link BrowserTools.secureFill forwards autoMap/source and propagates stepHint + sanitized fieldKeys for ambiguous_field/no_matching_field", async () => {
  const device = { id: "ext-1", kind: "browser", name: "Chrome", browser: { enabled: true } };
  const bt = new BrowserTools({
    store: { data: { devices: [device] } },
    isLive: (id) => id === device.id,
    changed: () => {},
  });

  // 1. Step-1 email-only: forwards autoMap + source, returns allow-listed stepHint.
  const p1 = bt.secureFill(device.id, {
    tabId: 11,
    origin: "https://sso.example.test",
    autoMap: true,
    fields: [
      { key: "username", kind: "text", source: "username", autoMap: true, value: "colt@sso.test" },
      { key: "password", kind: "password", source: "value", autoMap: true, value: "TopSecret!99" },
    ],
  });
  const [ask1] = bt.asksFor(device.id);
  assert.equal(ask1.args.autoMap, true);
  assert.equal(ask1.args.fields[0].source, "username");
  assert.equal(ask1.args.fields[0].autoMap, true);
  assert.equal(ask1.args.fields[1].source, "value");
  bt.answer(device.id, ask1.id, {
    ok: true,
    result: {
      filled: ["username"],
      missing: [],
      stepHint: "No password input visible; submit/continue then fill password.",
    },
  });
  assert.deepEqual(await p1, {
    filled: ["username"],
    missing: [],
    stepHint: "No password input visible; submit/continue then fill password.",
  });

  // 2. Unknown stepHint is stripped (fail-closed allow-list).
  const p2 = bt.secureFill(device.id, {
    tabId: 11,
    origin: "https://sso.example.test",
    autoMap: true,
    fields: [{ key: "username", kind: "text", source: "username", autoMap: true, value: "colt@sso.test" }],
  });
  const [ask2] = bt.asksFor(device.id);
  bt.answer(device.id, ask2.id, {
    ok: true,
    result: { filled: ["username"], missing: [], stepHint: "arbitrary-untrusted-string" },
  });
  assert.deepEqual(await p2, { filled: ["username"], missing: [] });

  // 3. ambiguous_field propagates error.secureCode + sanitized fieldKeys (rejecting unsafe strings).
  const p3 = bt.secureFill(device.id, {
    tabId: 11,
    origin: "https://sso.example.test",
    autoMap: true,
    fields: [{ key: "username", kind: "text", source: "username", autoMap: true, value: "colt@sso.test" }],
  });
  const [ask3] = bt.asksFor(device.id);
  bt.answer(device.id, ask3.id, {
    ok: false,
    code: "ambiguous_field",
    error: "Multiple username inputs match.",
    fieldKeys: ["primary_email", "recovery_email", "bad key with spaces!"],
  });
  await assert.rejects(
    () => p3,
    (err) =>
      err.secureCode === "ambiguous_field" &&
      Array.isArray(err.fieldKeys) &&
      err.fieldKeys.length === 2 &&
      err.fieldKeys[0] === "primary_email" &&
      err.fieldKeys[1] === "recovery_email",
  );

  // 4. no_matching_field propagates error.secureCode + fieldKeys.
  const p4 = bt.secureFill(device.id, {
    tabId: 11,
    origin: "https://sso.example.test",
    autoMap: true,
    fields: [{ key: "username", kind: "text", source: "username", autoMap: true, value: "colt@sso.test" }],
  });
  const [ask4] = bt.asksFor(device.id);
  bt.answer(device.id, ask4.id, {
    ok: false,
    code: "no_matching_field",
    error: "No matching login input found.",
    fieldKeys: ["q"],
  });
  await assert.rejects(
    () => p4,
    (err) =>
      err.secureCode === "no_matching_field" &&
      Array.isArray(err.fieldKeys) &&
      err.fieldKeys.length === 1 &&
      err.fieldKeys[0] === "q",
  );
});


