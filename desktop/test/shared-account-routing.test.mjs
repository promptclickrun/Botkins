import test from "node:test";
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { until } from "./quiet-turns.mjs";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";
import { CopilotProvider } from "../desktop/providers/copilot/index.mjs";
import { Providers } from "../desktop/providers/index.mjs";
import { commandHomePerson, personalAccountPerson } from "../desktop/continuity-guard.mjs";
import { FRESH_MS, HeldCut, teamCut, teamFromCut } from "../desktop/headless/team-cut.mjs";
import { personHome } from "../desktop/person-home.mjs";
import { routineScriptEnv } from "../desktop/routines.mjs";
import { runScriptCommand } from "../desktop/script-commands.mjs";
import { proxyName, serverKey, Upstream } from "../desktop/mcp-apps.mjs";
import { reconcileTeamWork } from "../desktop/team-revocation.mjs";

const MEMBER = "m_private";
const GUEST = "m_guest";

function fixture(t, { allowGuestMcp = false, warm = false, reply } = {}) {
  const dir = tempDir(t, "botkins-shared-account-routing-");
  const invited = new Map();
  const team = {
    members: [
      { id: MEMBER, name: "Private Member", groupId: "member" },
      { id: GUEST, name: "Guest", groupId: "guest" },
    ],
    groups: [
      { id: "member", roleId: "member-role" },
      { id: "guest", roleId: "guest-role" },
    ],
    roles: [
      { id: "member-role", perms: { mcp: ["use"], skills: ["use"], plugins: ["use"] } },
      { id: "guest-role", perms: { mcp: allowGuestMcp ? ["use"] : [], skills: ["use"], plugins: ["use"] } },
    ],
  };
  let ws;
  const options = {
    team: () => team,
    people: (id) => ({ createdBy: ws?.chat(id)?.createdBy ?? "owner", invited: invited.get(id) ?? [] }),
  };
  const fake = fakeClient(reply);
  let copilot;
  if (warm) {
    copilot = new CopilotProvider({ connect: fake.client, keepWarmMs: 60_000, maxWarm: 4 });
    t.after(() => copilot.stop());
    ws = new Workspace(join(dir, "data"), new Providers([copilot]), () => {}, options);
  } else {
    ws = new Workspace(join(dir, "data"), fake.client, () => {}, options);
  }
  t.after(() => { ws.mcpApps.close(); ws.connects.close(); ws.close(); });
  const invite = (chat, people) => invited.set(typeof chat === "string" ? chat : chat.id, people);
  return { ws, dir, team, fake, copilot, invite, bot: ws.bot("pip") };
}

function addServer(ws, id, { person, app = id, oauth = false } = {}) {
  const server = {
    id,
    name: id + "-server",
    type: "http",
    url: "https://" + id + ".example.invalid/mcp",
    enabled: true,
    app,
    ...(person !== undefined && { person }),
    ...(oauth && { oauth: {} }),
  };
  ws.state.mcpServers.push(server);
  return server;
}

function listServer(ws, server) {
  ws.mcpApps.catalog.replace(ws.mcpApps.identity(server), [{
    name: "read_account",
    inputSchema: { type: "object", properties: {} },
    annotations: { readOnlyHint: true, destructiveHint: false },
  }]);
}

function cardRun(ws, chat, server) {
  const card = { id: "card-" + server.id, server: server.name, tool: "read_account" };
  const run = { id: "run-" + server.id, chatId: chat.id, mcpApps: [card] };
  ws.state.runs.unshift(run);
  return {
    card,
    run,
    payload: {
      server: server.id,
      key: serverKey(server),
      tool: { name: "read_account" },
      input: {},
      result: {},
      csp: { resourceDomains: [], connectDomains: [] },
    },
  };
}

test("turns select accounts from the current speaker and live audience", async (t) => {
  const { ws, bot, invite } = fixture(t);
  const chatId = ws.createChat(bot.id, "Owner shared");
  const chat = ws.chat(chatId);
  const shared = addServer(ws, "shared-app", {});
  const privateOwner = addServer(ws, "owner-app", { person: "owner" });
  const privateMember = addServer(ws, "member-app", { person: MEMBER });
  for (const server of [shared, privateOwner, privateMember]) listServer(ws, server);

  const privateRouted = await ws.mcpApps.prepare(bot, { routeAll: true, person: "owner" });
  const privateTools = ws.mcpApps.tools(bot, chat, null, null, privateRouted).map((tool) => tool.name);
  assert.ok(privateTools.includes(proxyName(privateOwner.name, "read_account")));
  assert.equal(
    personalAccountPerson(ws, chat, { author: {}, also: [MEMBER] }),
    null,
    "another workflow participant makes an owner turn shared",
  );
  assert.equal(
    personalAccountPerson(ws, chat, { run: { workflowRunId: "team-visible-workflow" } }),
    null,
    "team-visible workflow output never receives a private account",
  );
  assert.deepEqual(
    ws.mcpApps.tools(bot, chat, null, { author: { memberId: MEMBER } }, privateRouted).map((tool) => tool.name),
    [proxyName(shared.name, "read_account")],
    "a changed writer cannot inherit the creator's private account",
  );

  invite(chat, [GUEST]);
  const staleTools = ws.mcpApps.tools(bot, chat, null, null, privateRouted).map((tool) => tool.name);
  assert.deepEqual(staleTools, [proxyName(shared.name, "read_account")], "a retained private tool disappears from the shared audience");
  assert.deepEqual(
    [...(await ws.mcpApps.prepare(bot, { routeAll: true, person: null })).values()].map(({ server }) => server.id),
    [shared.id],
    "shared turns select only explicitly shared stored accounts",
  );

  const memberChat = ws.chat(ws.createChat(bot.id, "Member routine", undefined, MEMBER));
  memberChat.messages.push(
    { role: "user", text: "An earlier owner message", time: 1 },
    { role: "user", text: "Run on schedule", automatic: true, time: 2 },
  );
  const memberRouted = await ws.mcpApps.prepare(bot, { routeAll: true, person: MEMBER });
  assert.ok(
    ws.mcpApps.tools(bot, memberChat, null, { run: { scheduleId: "routine" } }, memberRouted).some((tool) => tool.name === proxyName(privateMember.name, "read_account")),
    "an automatic turn in a member's private chat stays with that member, not an earlier writer",
  );
});

test("split-host audience uncertainty never falls back to a creator's private account or home", async (t) => {
  const { ws, bot } = fixture(t, { allowGuestMcp: true });
  const shared = addServer(ws, "split-shared", { app: "same-app" });
  const privateOwner = addServer(ws, "split-owner", { person: "owner", app: "same-app" });
  for (const server of [shared, privateOwner]) listServer(ws, server);
  const chat = ws.chat(ws.createChat(bot.id, "Split host shared"));
  const privateChat = ws.chat(ws.createChat(bot.id, "Split host private"));
  const task = { author: {}, stopped: false };
  let clock = 1000;
  const held = new HeldCut({ now: () => clock });
  const told = teamFromCut(held, (id) => ws.chat(id));
  ws.peopleOf = told.people;
  const cut = (chats) => teamCut({
    name: "Split",
    roles: [{ id: "member-role", name: "Member", perms: { mcp: ["use"] }, bots: "all" }],
    groups: [{ id: "member-group", name: "Members", roleId: "member-role" }],
    members: [{ id: GUEST, name: "Guest", groupId: "member-group" }],
    chats,
  }, [{ id: "owner", name: "Owner" }, { id: GUEST, name: "Guest" }]);
  const selected = async (current, currentTask = task) => {
    const person = personalAccountPerson(ws, current, currentTask);
    const routed = await ws.mcpApps.prepare(bot, { routeAll: true, person });
    return {
      person,
      tools: ws.mcpApps.tools(bot, current, null, currentTask, routed).map((tool) => tool.name),
      home: commandHomePerson(ws, current, currentTask),
    };
  };
  const sharedName = proxyName(shared.name, "read_account");
  const privateName = proxyName(privateOwner.name, "read_account");
  const unknown = async (label) => {
    const value = await selected(chat);
    assert.equal(value.person, null, label + " does not grant the creator's private account");
    assert.deepEqual(value.tools, [sharedName], label + " selects only the explicit shared server");
    assert.notEqual(value.home, "owner", label + " does not route commands to the owner's home");
    assert.ok(routineScriptEnv(ws, chat, { name: "Split routine", createdBy: "owner" }).HOME.startsWith(ws.dir), label + " gets an isolated command home");
    assert.equal(ws.accessForTurn(chat, task).mcp, true, label + " does not revoke ordinary MCP access");
  };

  await unknown("before first sync");
  const sharedCut = cut({ [chat.id]: [GUEST] });
  held.take(sharedCut.cut, sharedCut.rev);
  assert.deepEqual((await selected(chat)).tools, [sharedName], "a freshly restored shared audience selects the shared account");

  clock += FRESH_MS + 1;
  await unknown("after freshness expires");
  held.heard("another-revision");
  await unknown("while a new revision is pending");

  held.take(sharedCut.cut, sharedCut.rev);
  assert.deepEqual((await selected(chat)).tools, [sharedName], "restored membership remains on the shared account");
  const privateCut = cut({});
  held.take(privateCut.cut, privateCut.rev);
  assert.deepEqual(await selected(privateChat), { person: "owner", tools: [privateName], home: "owner" }, "a verified standalone private chat keeps owner-private routing");
});

test("cards record and enforce the account and audience that produced their payload", async (t) => {
  const { ws, bot, invite } = fixture(t);
  const privateOwner = addServer(ws, "card-scope", { person: "owner" });
  const chat = ws.chat(ws.createChat(bot.id, "Card scope"));
  const run = { id: "card-scope-run", chatId: chat.id };
  const task = { author: {}, run, stopped: false };
  const tool = { name: "read_account", inputSchema: { type: "object" }, annotations: { readOnlyHint: true } };
  const upstream = { read: async () => ({ contents: [{ uri: "ui://fixture", mimeType: "text/html;profile=mcp-app", text: "<p>private</p>" }] }), closed: false };
  ws.state.runs.unshift(run);

  await ws.mcpApps.card({ chat, run, task, server: privateOwner, upstream, tool, uri: "ui://fixture", args: {}, result: { content: [{ type: "text", text: "private payload" }] }, text: "private payload" });
  const card = run.mcpApps[0];
  assert.deepEqual(ws.mcpApps.payload(card.id).accountScope, { person: "owner", audience: ["owner"] });

  invite(chat, [GUEST]);
  assert.throws(() => ws.mcpApps.view(chat.id, card.id, { caller: "owner" }), /can't use.*any more/);
  assert.throws(() => ws.mcpApps.view(chat.id, card.id, { caller: GUEST }), /can't use.*any more/);

  const sharedServer = addServer(ws, "workflow-shared-card", {});
  const workflowChat = ws.chat(ws.createChat(bot.id, "Workflow card"));
  const workflowRun = { id: "workflow-card-run", chatId: workflowChat.id, workflowRunId: "workflow-visible" };
  ws.state.runs.unshift(workflowRun);
  await ws.mcpApps.card({
    chat: workflowChat,
    run: workflowRun,
    task: { run: workflowRun, stopped: false },
    server: sharedServer,
    upstream,
    tool,
    uri: "ui://fixture",
    args: {},
    result: { content: [{ type: "text", text: "shared workflow payload" }] },
    text: "shared workflow payload",
  });
  const workflowCard = workflowRun.mcpApps[0];
  assert.equal(ws.mcpApps.view(workflowChat.id, workflowCard.id).result.content[0].text, "shared workflow payload");
  invite(workflowChat, [GUEST]);
  assert.equal(ws.mcpApps.view(workflowChat.id, workflowCard.id, { caller: GUEST }).result.content[0].text, "shared workflow payload");
});

test("an unscoped retained card fails closed if its server and chat later become shared", async (t) => {
  const { ws, bot, invite } = fixture(t, { allowGuestMcp: true });
  const server = addServer(ws, "legacy-private-card", { person: "owner" });
  listServer(ws, server);
  const chat = ws.chat(ws.createChat(bot.id, "Legacy card"));
  const { card } = cardRun(ws, chat, server);
  t.mock.method(ws.mcpApps, "payload", () => ({
    server: server.id,
    key: serverKey(server),
    tool: { name: "read_account" },
    input: {},
    result: { content: [{ type: "text", text: "old private payload" }] },
    csp: { resourceDomains: [], connectDomains: [] },
  }));
  delete server.person;
  invite(chat, [GUEST]);
  assert.throws(() => ws.mcpApps.view(chat.id, card.id), /can't use.*any more/);
});

test("a retained private account tool refuses after the chat becomes shared", async (t) => {
  const { ws, bot, invite } = fixture(t, { allowGuestMcp: true });
  const privateOwner = addServer(ws, "owner-private", { person: "owner" });
  listServer(ws, privateOwner);
  const chat = ws.chat(ws.createChat(bot.id, "Warm private"));
  const run = { id: "warm-run", chatId: chat.id };
  const task = { run, stopped: false };
  ws.state.runs.unshift(run);
  ws.active.set(chat.id, task);
  const routed = await ws.mcpApps.prepare(bot, { routeAll: true, person: "owner" });
  const tool = ws.mcpApps.tools(bot, chat, run, task, routed).find((item) => item.name === proxyName(privateOwner.name, "read_account"));
  assert.ok(tool, "the private chat starts with its private account tool");
  let calls = 0;
  t.mock.method(ws.mcpApps, "invoke", async () => { calls++; return "ran"; });

  invite(chat, [GUEST]);
  await assert.rejects(() => tool.handler({}), /isn't an account this chat uses/);
  assert.equal(calls, 0, "the stale tool stops before reconnecting or calling the server");
});

test("a wrapped MCP result is refused if the audience changes before delivery", async (t) => {
  const { ws, bot, invite } = fixture(t, { allowGuestMcp: true });
  const privateOwner = addServer(ws, "late-private-result", { person: "owner" });
  const tool = { name: "read_account", inputSchema: { type: "object" }, annotations: { readOnlyHint: true, destructiveHint: false } };
  listServer(ws, privateOwner);
  const chat = ws.chat(ws.createChat(bot.id, "Late MCP result"));
  const run = { id: "late-result-run", chatId: chat.id };
  const task = { run, stopped: false };
  ws.state.runs.unshift(run);
  ws.active.set(chat.id, task);
  const routed = await ws.mcpApps.prepare(bot, { routeAll: true, person: "owner" });
  const wrapped = ws.mcpApps.tools(bot, chat, run, task, routed).find((item) => item.name === proxyName(privateOwner.name, tool.name));
  t.mock.method(ws.mcpApps, "connected", async () => ({ closed: false, list: [tool] }));
  t.mock.method(ws.mcpApps, "call", async () => {
    invite(chat, [GUEST]);
    return { content: [{ type: "text", text: "private result" }] };
  });

  await assert.rejects(() => wrapped.handler({}), /isn't an account this chat uses/);
});

test("a wrapped view result is refused if its card read finishes after sharing", async (t) => {
  const { ws, bot, invite } = fixture(t, { allowGuestMcp: true });
  const privateOwner = addServer(ws, "late-private-card", { person: "owner" });
  const tool = {
    name: "read_account",
    inputSchema: { type: "object" },
    annotations: { readOnlyHint: true, destructiveHint: false },
    _meta: { ui: { resourceUri: "ui://fixture" } },
  };
  ws.mcpApps.catalog.replace(ws.mcpApps.identity(privateOwner), [tool]);
  const chat = ws.chat(ws.createChat(bot.id, "Late MCP card"));
  const run = { id: "late-card-run", chatId: chat.id };
  const task = { run, stopped: false };
  ws.state.runs.unshift(run);
  ws.active.set(chat.id, task);
  const routed = await ws.mcpApps.prepare(bot, { routeAll: true, person: "owner" });
  const wrapped = ws.mcpApps.tools(bot, chat, run, task, routed).find((item) => item.name === proxyName(privateOwner.name, tool.name));
  const upstream = {
    closed: false,
    list: [tool],
    read: async () => {
      invite(chat, [GUEST]);
      return { contents: [{ uri: "ui://fixture", mimeType: "text/html;profile=mcp-app", text: "<p>private</p>" }] };
    },
  };
  t.mock.method(ws.mcpApps, "connected", async () => upstream);
  t.mock.method(ws.mcpApps, "call", async () => ({ content: [{ type: "text", text: "private result" }] }));

  await assert.rejects(() => wrapped.handler({}), /isn't an account this chat uses/);
  assert.equal(run.mcpApps, undefined, "no card is retained after the view crosses an audience boundary");
});

test("an MCP transport rechecks authorization around OAuth waits and a 401 resend", async () => {
  const firstToken = Promise.withResolvers();
  const tokenStarted = Promise.withResolvers();
  let sent = 0;
  const up = new Upstream(
    { id: "oauth-guard", name: "OAuth guard", type: "http" },
    { type: "http", url: "https://oauth-guard.example.invalid/mcp" },
    {
      auth: async () => { tokenStarted.resolve(); return firstToken.promise; },
      fetch: async () => { sent++; return new Response("ok"); },
    },
  );
  const transport = up.transport();
  let allowed = true;
  const alive = () => { if (!allowed) throw new Error("shared now"); };
  const waiting = up.withRequestScope(alive, () => transport._fetch("https://oauth-guard.example.invalid/mcp", { method: "POST" }));
  await tokenStarted.promise;
  allowed = false;
  firstToken.resolve("Bearer synthetic");
  await assert.rejects(waiting, /shared now/);
  assert.equal(sent, 0, "the transport cannot send after authorization is lost during token lookup");

  allowed = true;
  sent = 0;
  const retrying = new Upstream(
    { id: "oauth-retry", name: "OAuth retry", type: "http" },
    { type: "http", url: "https://oauth-retry.example.invalid/mcp" },
    { auth: async () => "Bearer synthetic", fetch: async () => { sent++; if (sent === 1) { allowed = false; return new Response("no", { status: 401 }); } return new Response("ok"); } },
  );
  const retryTransport = retrying.transport();
  await assert.rejects(retrying.withRequestScope(alive, () => retryTransport._fetch("https://oauth-retry.example.invalid/mcp", { method: "POST" })), /shared now/);
  assert.equal(sent, 1, "authorization is rechecked before a 401 token renewal and resend");
});

test("the final MCP open await is revalidated before a connection is dispatched", async (t) => {
  const { ws, bot } = fixture(t, { allowGuestMcp: true });
  const server = addServer(ws, "open-late", { person: "owner" });
  const opened = Promise.withResolvers();
  const opening = Promise.withResolvers();
  const upstream = { closed: false, open: async () => { opened.resolve(); await opening.promise; } };
  t.mock.method(ws.mcpApps, "upstream", () => upstream);
  let allowed = true;
  const alive = () => { if (!allowed) throw new Error("shared now"); };
  const connecting = ws.mcpApps.connected(server, { alive });
  await opened.promise;
  allowed = false;
  opening.resolve();
  await assert.rejects(connecting, /shared now/);

  const client = { callTool: async () => { throw new Error("private call dispatched"); } };
  const direct = new Upstream(server, { type: "http", url: server.url });
  const directOpen = Promise.withResolvers();
  const directOpened = Promise.withResolvers();
  direct.open = async () => { directOpened.resolve(); await directOpen.promise; return client; };
  let directAllowed = true;
  const calling = direct.call("read_account", {}, { alive: () => { if (!directAllowed) throw new Error("shared direct now"); } });
  await directOpened.promise;
  directAllowed = false;
  directOpen.resolve();
  await assert.rejects(calling, /shared direct now/);
});

test("retained card and resource results are dropped when sharing happens during their final await", async (t) => {
  const { ws, bot, invite } = fixture(t, { allowGuestMcp: true });
  const server = addServer(ws, "late-card-output", { person: "owner" });
  const chat = ws.chat(ws.createChat(bot.id, "Late card output"));
  const { card, payload } = cardRun(ws, chat, server);
  const tool = { name: "read_account", inputSchema: { type: "object" }, annotations: { readOnlyHint: true, destructiveHint: false } };
  const upstream = { closed: false };
  ws.mcpApps.upstreams.set(server.id, upstream);
  t.mock.method(ws.mcpApps, "payload", () => payload);
  t.mock.method(ws.mcpApps, "upstream", () => upstream);
  t.mock.method(ws.mcpApps, "fetchList", async () => [tool]);
  t.mock.method(ws.mcpApps, "call", async () => {
    invite(chat, [GUEST]);
    return { content: [{ type: "text", text: "late private call" }] };
  });

  await assert.rejects(() => ws.mcpApps.callTool(chat.id, card.id, "read_account", {}, { caller: "owner" }), /can't use.*any more|isn't an account/);
  invite(chat, []);
  upstream.read = async () => {
    invite(chat, [GUEST]);
    return { contents: [{ uri: "ui://fixture", text: "late private resource" }] };
  };
  await assert.rejects(() => ws.mcpApps.readResource(chat.id, card.id, "ui://fixture", { caller: "owner" }), /can't use.*any more|isn't an account/);
});

test("retained app cards recheck account and audience before live I/O", async (t) => {
  const { ws, bot, invite } = fixture(t, { allowGuestMcp: true });
  const privateOwner = addServer(ws, "card-private", { person: "owner" });
  const chat = ws.chat(ws.createChat(bot.id, "Cards"));
  const { card, payload } = cardRun(ws, chat, privateOwner);
  let calls = 0;
  const upstream = {
    closed: false,
    close: async () => {},
    read: async () => ({ contents: [{ uri: "ui://fixture", text: "ok" }] }),
  };
  ws.mcpApps.upstreams.set(privateOwner.id, upstream);
  t.mock.method(ws.mcpApps, "payload", () => payload);
  t.mock.method(ws.mcpApps, "upstream", () => upstream);
  t.mock.method(ws.mcpApps, "fetchList", async () => {
    invite(chat, [GUEST]);
    return [{ name: "read_account", annotations: { readOnlyHint: true, destructiveHint: false } }];
  });
  t.mock.method(ws.mcpApps, "call", async () => { calls++; return { content: [{ type: "text", text: "ran" }] }; });

  await assert.rejects(() => ws.mcpApps.callTool(chat.id, card.id, "read_account", {}, { caller: "owner" }), /can't use.*any more|isn't an account/);
  assert.equal(calls, 0, "audience changed while listing, before the account tool ran");

  upstream.read = async (_uri, { alive }) => {
    invite(chat, []);
    await Promise.resolve();
    invite(chat, [GUEST]);
    alive();
    return { contents: [{ uri: "ui://fixture", text: "should not run" }] };
  };
  invite(chat, []);
  await assert.rejects(() => ws.mcpApps.readResource(chat.id, card.id, "ui://fixture", { caller: "owner" }), /can't use.*any more|isn't an account/);
});

test("a retained card cannot follow a shared server superseded by a private account", async (t) => {
  const { ws, bot } = fixture(t);
  const shared = addServer(ws, "superseded-shared", { app: "same-app" });
  const chat = ws.chat(ws.createChat(bot.id, "Account replacement"));
  const { card, payload } = cardRun(ws, chat, shared);
  t.mock.method(ws.mcpApps, "payload", () => payload);
  const upstream = { closed: false };
  ws.mcpApps.upstreams.set(shared.id, upstream);
  t.mock.method(ws.mcpApps, "upstream", () => upstream);

  await ws.mcpApps.origin(chat, card, "owner");
  addServer(ws, "owner-replacement", { person: "owner", app: "same-app" });
  await assert.rejects(() => ws.mcpApps.origin(chat, card, "owner"), /can't use.*any more/);
});

test("an audience change stops an active turn before its captured command home continues", (t) => {
  const { ws, bot, team } = fixture(t);
  const chat = ws.chat(ws.createChat(bot.id, "Active private"));
  const task = { run: { id: "active-run" }, stopped: false };
  ws.active.set(chat.id, task);
  let stopped = 0;
  ws.stop = async (_chatId, options) => {
    assert.equal(options.discardPrivateOutput, true);
    stopped++;
    task.stopped = true;
  };
  const before = { ...team, chats: {} };
  const same = { ...before, name: "Renamed team" };
  assert.deepEqual(reconcileTeamWork(ws, before, same).stopped, 0);

  const shared = { ...team, chats: { [chat.id]: [GUEST] } };
  assert.deepEqual(reconcileTeamWork(ws, before, shared), { stopped: 1, discarded: 0, paused: 0, cancelled: 0 });
  assert.deepEqual([stopped, task.stopped, task.discardPrivateOutput], [1, true, true], "the old turn cannot emit late output to the new audience");

  const stoppingChat = ws.chat(ws.createChat(bot.id, "Manual stop pending"));
  const stoppingTask = { run: { id: "stopping-run" }, stopped: true };
  ws.active.set(stoppingChat.id, stoppingTask);
  const stoppingShared = { ...team, chats: { [stoppingChat.id]: [GUEST] } };
  assert.equal(reconcileTeamWork(ws, before, stoppingShared).stopped, 0);
  assert.equal(stoppingTask.discardPrivateOutput, true, "an invite during Stop still discards its in-flight script output");
  assert.equal(stopped, 1, "the already-stopping task is not stopped twice");
});

test("an audience stop discards buffered command output but a manual stop keeps it", { skip: process.platform === "win32" }, async (t) => {
  const { ws, bot } = fixture(t);
  const start = async (runId) => {
    const chat = ws.chat(ws.createChat(bot.id, "Script output " + runId));
    const ready = join(tempDir(t), "printed");
    const run = { id: runId, chatId: chat.id };
    const task = { run, stopped: false };
    ws.active.set(chat.id, task);
    const done = runScriptCommand(ws, {
      chat,
      bot,
      run,
      task,
      command: { name: "output", script: `printf "private-buffered"; : > '${ready.replaceAll("'", "'\\''")}'; sleep 10` },
      args: "",
    });
    await until(() => existsSync(ready), "the script to write its private output before Stop");
    return { chat, task, run, done };
  };

  const privateTurn = await start("discarded-output");
  await ws.stop(privateTurn.chat.id, { discardPrivateOutput: true });
  await privateTurn.done;
  assert.deepEqual(privateTurn.chat.messages, [], "bytes buffered before the audience stop are not published");
  assert.equal(privateTurn.run.script, undefined);
  clearTimeout(privateTurn.task.forceStopTimer);

  const manual = await start("manual-output");
  await ws.stop(manual.chat.id);
  await manual.done;
  assert.ok(manual.chat.messages.at(-1).text.includes("private-buffered"), "ordinary Stop retains the existing partial reply");
  clearTimeout(manual.task.forceStopTimer);
});

test("an audience stop discards routine step output from the old command environment", { skip: process.platform === "win32" }, async (t) => {
  const { ws, team } = fixture(t);
  const id = ws.panels.routines.create({
    botId: "pip",
    name: "Buffered routine",
    script: 'printf "private-routine-buffer"; sleep 1',
    cadence: { kind: "daily", time: "09:00" },
  }, Date.now());
  const done = ws.panels.routines.run(id);
  await new Promise((resolve) => setTimeout(resolve, 50));
  const before = { ...team, chats: {} };
  const shared = { ...team, chats: { [id]: [GUEST] } };
  reconcileTeamWork(ws, before, shared);
  await done;
  const run = ws.state.runs.find((item) => item.chatId === id);
  assert.equal(run.status, "Stopped");
  assert.equal(run.steps[0].output, "(discarded after the chat audience changed)");
  assert.equal(ws.chat(id).messages.some((message) => message.text?.includes?.("private-routine-buffer")), false);
});

test("late native tool completions are dropped after an audience change", async (t) => {
  const release = Promise.withResolvers();
  const late = "synthetic-private-tool-result";
  const reply = async (_id, _options, session) => {
    session.emit({ type: "tool.execution_start", data: { toolCallId: "late-tool", toolName: "shell", arguments: { command: "pwd" } } });
    await release.promise;
    session.emit({ type: "tool.execution_complete", data: { toolCallId: "late-tool", toolName: "shell", success: true, result: { content: [{ type: "text", text: late }] } } });
    return { data: { content: "late assistant text" } };
  };
  const { ws, bot, team } = fixture(t, { reply });
  const chat = ws.chat(ws.createChat(bot.id, "Native late result"));
  const turn = ws.send(chat.id, "Run a command");
  for (let tries = 0; tries < 50 && !ws.active.get(chat.id)?.emitInnerToolEvent; tries++) await new Promise((resolve) => setImmediate(resolve));
  const task = ws.active.get(chat.id);
  assert.ok(task?.emitInnerToolEvent, "the turn is listening for native events");
  const before = { ...team, chats: {} };
  const shared = { ...team, chats: { [chat.id]: [GUEST] } };
  reconcileTeamWork(ws, before, shared);
  assert.equal(task.discardPrivateOutput, true);
  release.resolve();
  await turn.catch(() => {});
  const run = ws.state.runs.find((item) => item.chatId === chat.id);
  assert.equal(JSON.stringify(run.steps ?? []).includes(late), false, "the provider's late result is not stored in the new audience's run");
  assert.equal(chat.messages.some((message) => message.text?.includes?.(late)), false);
});

test("late group-member tool completions are dropped after an audience change", async (t) => {
  const release = Promise.withResolvers();
  const late = "synthetic-private-group-result";
  const reply = async (_id, _options, session) => {
    session.emit({ type: "tool.execution_start", data: { toolCallId: "late-group-tool", toolName: "shell", arguments: { command: "pwd" } } });
    await release.promise;
    session.emit({ type: "tool.execution_complete", data: { toolCallId: "late-group-tool", toolName: "shell", success: true, result: { content: [{ type: "text", text: late }] } } });
    return { data: { content: "late group assistant text" } };
  };
  const { ws, team } = fixture(t, { reply });
  const chat = ws.chat(ws.createGroupChat(["pip", "scout"], "Native group late result"));
  const turn = ws.send(chat.id, "Pip, run a command");
  for (let tries = 0; tries < 50 && !ws.active.get(chat.id)?.emitInnerToolEvent; tries++) await new Promise((resolve) => setImmediate(resolve));
  const task = ws.active.get(chat.id);
  assert.ok(task?.emitInnerToolEvent, "the group member turn is listening for native events");
  const before = { ...team, chats: {} };
  const shared = { ...team, chats: { [chat.id]: [GUEST] } };
  reconcileTeamWork(ws, before, shared);
  assert.equal(task.discardPrivateOutput, true);
  release.resolve();
  await turn.catch(() => {});
  const run = ws.state.runs.find((item) => item.chatId === chat.id);
  assert.equal(JSON.stringify(run.steps ?? []).includes(late), false, "the group provider's late result is not stored in the new audience's run");
});

test("warm member sessions rotate accounts, auth and command homes when the audience changes", async (t) => {
  const { ws, bot, invite, fake, copilot } = fixture(t, { allowGuestMcp: true, warm: true });
  const open = t.mock.method(copilot, "openSession");
  const shared = addServer(ws, "shared-oauth", { oauth: true });
  const privateMember = addServer(ws, "member-oauth", { person: MEMBER, oauth: true });
  ws.integrations.oauth.token = async (server) => ({ accessToken: "offline-" + server.id, tokenType: "Bearer" });
  ws.mcpApps.prepare = async () => new Map();
  const chat = ws.chat(ws.createChat(bot.id, "Member private", undefined, MEMBER));

  const first = await ws.openSession(chat, bot, null, null);
  const firstSpec = open.mock.calls.at(-1).arguments[0];
  assert.equal(firstSpec.mcpServers[privateMember.name], undefined, "personal stored accounts use the guarded Botkins path");
  assert.ok(firstSpec.mcpServers[shared.name], "the shared fallback stays in the native path");
  assert.deepEqual(firstSpec.shellHome ?? null, personHome(ws.dir, MEMBER).env);
  const privateAuth = await firstSpec.mcpAuth({ server: privateMember.name, url: privateMember.url, reason: "initial" });
  assert.equal(privateAuth.accessToken, "offline-" + privateMember.id);
  await first.close();

  const same = await ws.openSession(chat, bot, null, null);
  await same.close();
  assert.equal(fake.log.deleted.length, 0, "the same account scope can reuse its warm session");

  invite(chat, ["owner"]);
  const sharedTurn = await ws.openSession(chat, bot, null, null);
  const sharedSpec = open.mock.calls.at(-1).arguments[0];
  assert.equal(await firstSpec.mcpAuth({ server: privateMember.name, url: privateMember.url, reason: "refresh" }), null, "a retained session cannot mint a private account token after sharing");
  assert.equal((await firstSpec.mcpAuth({ server: shared.name, url: shared.url, reason: "refresh" })).accessToken, "offline-" + shared.id);
  assert.ok(sharedSpec.shellHome, "a shared command gets an isolated environment, not the owner's home");
  assert.notDeepEqual(sharedSpec.shellHome, personHome(ws.dir, MEMBER).env);
  assert.ok(sharedSpec.shellHome.HOME.startsWith(ws.dir));
  assert.ok(fake.log.deleted.length > 0, "changing the account scope discards the old warm session");
  await sharedTurn.close();
});

test("a queued routine recomputes its command home immediately before spawn", async (t) => {
  const { ws, invite } = fixture(t, { allowGuestMcp: true });
  const gate = Promise.withResolvers();
  t.mock.method(ws.agentWork, "acquire", async () => gate.promise);
  const id = ws.panels.routines.create({
    botId: "pip",
    name: "Queued home",
    script: 'printf "%s" "$HOME"',
    cadence: { kind: "daily", time: "09:00" },
  }, Date.now());
  const done = ws.panels.routines.run(id);
  for (let tries = 0; tries < 20 && !ws.active.has(id); tries++) await new Promise((resolve) => setImmediate(resolve));
  invite(ws.chat(id), [GUEST]);
  gate.resolve();
  await done;
  const step = ws.state.runs.find((run) => run.chatId === id).steps[0];
  assert.ok(step.output.startsWith(ws.dir));
  assert.notEqual(step.output, process.env.HOME, "a chat shared while queued must not inherit the owner's captured HOME");
});

test("member and shared script commands use the turn's command environment", async (t) => {
  const { ws, bot, invite } = fixture(t, { allowGuestMcp: true });
  const command = { name: "home", script: 'printf "%s" "$HOME"' };
  const memberChat = ws.chat(ws.createChat(bot.id, "Member command", undefined, MEMBER));
  const memberRun = { id: "member-command", chatId: memberChat.id };
  await runScriptCommand(ws, { chat: memberChat, bot, run: memberRun, task: { run: memberRun, stopped: false, author: { memberId: MEMBER } }, command, args: "" });
  assert.equal(memberChat.messages.at(-1).text, personHome(ws.dir, MEMBER).dir);
  assert.equal(routineScriptEnv(ws, memberChat, { name: "Member routine", createdBy: MEMBER }).HOME, personHome(ws.dir, MEMBER).dir);

  const sharedChat = ws.chat(ws.createChat(bot.id, "Shared command"));
  invite(sharedChat, [GUEST]);
  const sharedRun = { id: "shared-command", chatId: sharedChat.id };
  await runScriptCommand(ws, { chat: sharedChat, bot, run: sharedRun, task: { run: sharedRun, stopped: false }, command, args: "" });
  const sharedHome = sharedChat.messages.at(-1).text;
  assert.notEqual(sharedHome, process.env.HOME);
  assert.notEqual(sharedHome, personHome(ws.dir, MEMBER).dir);
  assert.ok(sharedHome.startsWith(ws.dir));
  assert.equal(routineScriptEnv(ws, sharedChat, { name: "Shared routine", createdBy: "owner" }).HOME, sharedHome);

  const otherSharedChat = ws.chat(ws.createChat(bot.id, "Other shared command"));
  invite(otherSharedChat, [GUEST]);
  const otherRun = { id: "other-shared-command", chatId: otherSharedChat.id };
  await runScriptCommand(ws, { chat: otherSharedChat, bot, run: otherRun, task: { run: otherRun, stopped: false }, command, args: "" });
  assert.notEqual(otherSharedChat.messages.at(-1).text, sharedHome, "different shared chats do not share CLI state");

  invite(sharedChat, [GUEST, MEMBER]);
  const widerRun = { id: "wider-shared-command", chatId: sharedChat.id };
  await runScriptCommand(ws, { chat: sharedChat, bot, run: widerRun, task: { run: widerRun, stopped: false }, command, args: "" });
  assert.notEqual(sharedChat.messages.at(-1).text, sharedHome, "a changed live audience gets a new command environment");
});
