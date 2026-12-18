import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { writeProfile } from "../desktop/bot-profile-files.mjs";
import { canReadPersonalContext, isOwnerOnlyChat } from "../desktop/continuity-guard.mjs";
import { HostDispatch } from "../desktop/host-dispatch.mjs";
import { Workspace } from "./starter.mjs";
import { fakeClient, tempDir, tick } from "./fake-copilot.mjs";

const peer = { profileId: "owner-id", serverId: "left", serverKey: "left-key", name: "Laptop",
  targetId: "right", targetKey: "right-key", targetName: "Desktop", verify: async () => {} };
const payload = () => ({ id: randomUUID(), sourceBotId: "pip", sourceBotName: "Pip", targetBotId: "scout", message: "  exact\nmessage  ", createdAt: Date.now() });
function setup(t, reply = async () => ({ data: { content: "answer" } }), dir = tempDir(t)) {
  const fake = fakeClient(reply);
  const ws = new Workspace(dir, fake.client, () => {});
  t.after(async () => {
    ws.hostDispatch.close();
    ws.close();
    await ws.mcpClosed;
  });
  return { ws, dir, log: fake.log, call: (op, arg, from = peer) => ws.hostDispatch.receive(from, op, arg) };
}
const status = (call, body) => call("status", { id: body.id, waitMs: 2500 });

test("a paired request begins without polling or approval and gets only the destination bot's tools and context", async t => {
  let names, config, folderExists, memory;
  const { ws, dir, call, log } = setup(t, async (_id, _options, session) => {
    names = session.toolNames();
    config = session.config();
    folderExists = existsSync(config.workingDirectory);
    memory = await session.tool("memory_read", {});
    return { data: { content: "answer" } };
  });
  ws.setPreferences({ approval: "ask", toolLoading: "always" });
  ws.setBotToolPolicy("scout", "wiki_search", "off", { scope: "tool" });
  ws.memory.save("scout", "Studio builds are blue.");
  ws.memory.save("pip", "Not for Scout.");
  writeProfile(ws, "scout", { file: "IDENTITY.md", previous: "", text: "I check the Studio builds." });
  ws.integrations.skillsFor = bot => ({ directories: [join(dir, bot.id, "skills")], disabled: [] });
  ws.integrations.serversFor = bot => ({ [bot.id]: { type: "local", command: "example", args: [] } });
  ws.plugins.session = async bot => ({ directories: [join(dir, bot.id, "plugins")], mcpServers: {} });
  const body = payload();
  const requests = [];
  ws.events.on("request", view => requests.push(view));
  assert.deepEqual(await call("submit", body), { status: "working" });
  const [task] = ws.hostDispatch.live.values();
  await task.done; // no status request to wake it
  assert.deepEqual(requests, []);
  assert.deepEqual(await call("status", body), { status: "answered", reply: "answer" });
  assert.equal(log.sent[0][1], body.message);
  assert.ok(names.includes("task_list") && names.includes("profile_read") && names.includes("ask_person"));
  for (const name of ["show_app", "side_pane_show", "side_pane_update", "side_pane_close", "side_pane_web", "render_ui", "render_card"]) {
    assert.ok(!names.includes(name), name);
    assert.equal(ws.policyFor(ws.bot("scout"), task.dispatchView, task.run, task, name), "denied", name);
  }
  assert.doesNotMatch(config.systemMessage.content, /Use render_card for an inline card/);
  for (const name of ["ask_teammate", "subagent_run", "subagent_status", "subagent_wait", "subagent_stop"]) assert.ok(names.includes(name), name);
  assert.match(config.systemMessage.content, /## Your team\n/);
  assert.match(config.systemMessage.content, /## Subagents\n/);
  for (const name of ["wiki_search", "memory_save", "memory_forget", "people_update", "profile_write", "payment_request", "list_host_teammates"]) {
    assert.ok(!names.includes(name), name);
  }
  assert.match(config.systemMessage.content, /I check the Studio builds/);
  assert.match(config.systemMessage.content, /Studio builds are blue/);
  assert.doesNotMatch(config.systemMessage.content, /Not for Scout/);
  assert.match(memory, /Studio builds are blue/);
  assert.deepEqual(config.skills.directories, [join(dir, "scout", "skills")]);
  assert.deepEqual(config.plugins.directories, [join(dir, "scout", "plugins")]);
  assert.deepEqual(Object.keys(config.mcp.servers), ["scout"]);
  assert.equal(dirname(config.workingDirectory), join(dir, "scratch", "dispatch"));
  assert.ok(folderExists && !existsSync(config.workingDirectory));
  assert.equal(ws.active.size, 0);
  assert.equal(ws.agentWork.running.size, 0);
  const chat = ws.chat(task.run.chatId);
  assert.equal(isOwnerOnlyChat(ws, chat), false);
  assert.equal(canReadPersonalContext(ws, chat, task), false);
  assert.equal(canReadPersonalContext(ws, task.dispatchView, task), false);
  assert.equal(chat.established, undefined);
  assert.throws(() => ws.submit(chat.id, "follow up"), /new chat/);
  assert.deepEqual(log.disconnected, log.created);
});

test("one-use destination approvals reject standing decisions without closing the request", async t => {
  const { ws, call } = setup(t, async () => {
    const [task] = ws.hostDispatch.live.values();
    const { action } = await ws.interactions.request(task.dispatchView, task, {
      kind: "permission", title: "Use a saved entry once?", credentialGrant: true, remember: false,
    });
    return { data: { content: action } };
  });
  const asked = Promise.withResolvers();
  ws.events.once("request", asked.resolve);
  const body = payload();
  await call("submit", body);
  const card = await asked.promise;
  for (const action of ["remember", "deny_always", "today"]) assert.throws(() => ws.interactions.respond(card.id, { action }));
  assert.equal(ws.interactions.snapshot().length, 1);
  ws.interactions.respond(card.id, { action: "deny" });
  assert.deepEqual(await status(call, body), { status: "answered", reply: "deny" });
});

test("status wakes on completion, and a retry returns the immutable receipt even across restart", async t => {
  const { ws, call, log, dir } = setup(t);
  const body = payload();
  await call("submit", body);
  assert.equal(Object.hasOwn(ws.snapshot(), "hostDispatch"), false);
  await assert.rejects(call("submit", { ...body, message: "other" }), /different message/);
  await assert.rejects(call("submit", { ...body, hops: 2 }), /different message/);
  for (const hops of [0, -1, 1.5, 3, "1", null]) await assert.rejects(call("submit", { ...payload(), hops }), /depth/);
  for (const changed of [{ serverKey: "other-key" }, { targetKey: "rotated" }, { profileId: "other" },
    { serverId: peer.targetId, serverKey: peer.targetKey, targetId: peer.serverId, targetKey: peer.serverKey }]) {
    await assert.rejects(call("status", body, { ...peer, ...changed }), /Unknown dispatch/);
  }
  await call("submit", { ...body, hops: 1 }); // same receipt for older senders
  const result = await status(call, body);
  assert.deepEqual(result, { status: "answered", reply: "answer" });
  assert.equal(log.sent.length, 1);
  const next = setup(t, undefined, dir);
  assert.deepEqual(await next.call("submit", body), result);
  assert.equal(next.log.sent.length, 0);
  assert.equal(next.ws.hostDispatch.persisted().hostDispatch.grants, undefined);
});

test("a stopped or previously pending request cannot start on upgrade", async t => {
  const { ws, call, log } = setup(t);
  const body = payload();
  assert.deepEqual(await call("cancel", body), { status: "cancelled" });
  assert.deepEqual(await call("submit", body), { status: "cancelled" });
  const [row] = ws.hostDispatch.records;
  const legacy = new HostDispatch(ws, { records: [{ ...row, status: "pending", message: "old", scope: "old" }], grants: [{ scope: "old", until: null }] });
  assert.deepEqual(await legacy.receive(peer, "status", body), { status: "cancelled" });
  assert.deepEqual(legacy.persisted(), { hostDispatch: { records: [row] } });
  assert.equal(log.sent.length, 0);
});

test("only eligible bots can run, including after waiting for a free slot", async t => {
  const { ws, call, log } = setup(t);
  ws.bot("pip").hidden = true;
  ws.bot("patch").teamwork = false;
  assert.deepEqual(await call("list"), [{ id: "scout", name: "Scout", role: "Research partner" }]);
  await assert.rejects(call("submit", { ...payload(), message: "a".repeat(16001) }));
  await assert.rejects(call("submit", { ...payload(), targetBotId: "patch" }), /unavailable/);
  const body = payload();
  const blocker = {};
  ws.agentWork.capacity.turn = 1;
  await ws.agentWork.acquire(blocker, "turn");
  await call("submit", body);
  assert.equal(ws.agentWork.waiting.size, 1);
  ws.bot("scout").hidden = true;
  ws.agentWork.release(blocker);
  const result = await status(call, body);
  assert.equal(result.status, "failed");
  assert.match(result.error, /teammate.*unavailable/i);
  ws.bot("scout").hidden = false;
  ws.setPreferences({ teamwork: false });
  await assert.rejects(call("submit", payload()), /unavailable/);
  assert.equal(log.sent.length, 0);
});

test("the destination can allow a tool without prompting, independent of payload settings", async t => {
  const { ws, call } = setup(t, async (_id, _options, session) => {
    const { kind } = await session.config().permissions.onRequest({ kind: "shell", fullCommandText: "pwd" }, {});
    return { data: { content: kind } };
  });
  ws.setPreferences({ approval: "all" });
  const body = { ...payload(), approval: "ask" };
  await call("submit", body);
  const answer = await status(call, body);
  assert.deepEqual(ws.interactions.snapshot(), []);
  assert.equal(answer.status, "answered");
  assert.match(answer.reply, /^approve/);
});

test("cancellation while verifying closes the live turn before opening a session", async t => {
  const { ws, call, log } = setup(t);
  const body = payload();
  const entered = Promise.withResolvers(), gate = Promise.withResolvers();
  await call("submit", body, { ...peer, verify: async () => { entered.resolve(); await gate.promise; } });
  const [task] = ws.hostDispatch.live.values();
  await entered.promise;
  await call("cancel", body);
  await ws.stop(task.run.chatId);
  gate.resolve();
  await task.done;
  assert.deepEqual(await call("submit", body), { status: "cancelled" });
  assert.equal(log.created.length, 0);
  assert.equal(ws.active.size, 0);
  assert.equal(ws.agentWork.running.size, 0);
});

test("verify the peer before loading owner context and again before sending the message", async t => {
  const { ws, call, log } = setup(t);
  for (const failAt of [1, 2]) {
    let checks = 0;
    const body = payload();
    await call("submit", body, { ...peer, verify: async () => { if (++checks === failAt) throw new Error("Removed: private profile data"); } });
    const task = [...ws.hostDispatch.live.values()][0];
    await task.done;
    const result = await call("status", body);
    assert.equal(result.status, "failed");
    assert.match(result.error, /verif.*(computer|host|link|pair)/i);
    assert.doesNotMatch(result.error, /private profile data/);
    assert.equal(checks, failAt);
    assert.equal(log.created.length, failAt - 1);
    assert.equal(log.sent.length, 0);
    assert.equal(ws.active.size, 0);
    if (task.temporaryFolder) assert.ok(!existsSync(task.temporaryFolder));
  }
});

test("revoking Teamwork or sharing the chat during startup prevents delivery", async t => {
  const { ws, call, log } = setup(t);
  for (const change of [() => { ws.bot("scout").teamwork = false; }, () => { ws.peopleOf = () => ({ invited: ["member"] }); }]) {
    const body = payload();
    let checks = 0;
    await call("submit", body, { ...peer, verify: async () => { if (++checks === 2) change(); } });
    assert.equal((await status(call, body)).status, "failed");
    ws.bot("scout").teamwork = true;
  }
  assert.equal(log.sent.length, 0);
});

test("source Stop cancels an in-flight local ask and its destination approval", { timeout: 8000 }, async t => {
  const { ws, call, log } = setup(t, async (id, _options, session) => {
    if (id.includes("-team-")) {
      await session.config().permissions.onRequest({ kind: "shell", fullCommandText: "pwd", intention: "Check the folder" }, {});
    } else await session.tool("ask_teammate", { teammate: "Patch", message: "Check folder" });
    return { data: { content: "late" } };
  });
  ws.setPreferences({ approval: "ask" });
  ws.childWork.waitMs = 1;
  const asked = Promise.withResolvers();
  ws.events.once("request", asked.resolve);
  const body = payload();
  await call("submit", body);
  const [task] = ws.hostDispatch.live.values();
  const request = await asked.promise;
  assert.equal(request.botId, "patch");
  assert.equal(request.ownerOnly, true);
  await tick(12);
  assert.equal((await call("status", body)).status, "working", "a one-shot dispatch must wait rather than promise a later turn");
  await call("cancel", body);
  await task.done;
  assert.equal((await call("status", body)).status, "cancelled");
  assert.ok(log.aborted.some(id => id.includes("-team-")));
  assert.deepEqual(ws.interactions.snapshot(), []);
  assert.equal(ws.childWork.live.size, 0);
  assert.equal(ws.agentWork.running.size, 0);
  assert.ok(!existsSync(task.temporaryFolder));
});

test("a one-shot dispatch collects its worker inline by default", async t => {
  const { ws, call } = setup(t, async (id, _options, session) => {
    if (id.includes("-sub-")) return { data: { content: "checked" } };
    const worker = JSON.parse(await session.tool("subagent_run", { task: "Check the log" }));
    return { data: { content: worker.reply } };
  });
  const body = payload();
  await call("submit", body);
  const [task] = ws.hostDispatch.live.values();
  await task.done;
  assert.deepEqual(await call("status", body), { status: "answered", reply: "checked" });
  assert.equal(ws.childWork.live.size, 0);
  assert.equal(ws.chat(task.run.chatId).childWork, undefined);
});

test("an uncollected worker closes before the dispatch scratch folder is removed", { timeout: 8000 }, async t => {
  const started = Promise.withResolvers();
  let stoppedInFolder = false;
  const { ws, call } = setup(t, async (id, _options, session) => {
    if (id.includes("-sub-")) {
      const close = Promise.withResolvers();
      session.onAbort = () => {
        stoppedInFolder = existsSync(session.config().workingDirectory);
        close.resolve();
      };
      started.resolve();
      await close.promise;
      return { data: { content: "late" } };
    }
    await session.tool("subagent_run", { task: "Check the log", async: true });
    await started.promise;
    return { data: { content: "already answered" } };
  });
  const body = payload();
  await call("submit", body);
  const [task] = ws.hostDispatch.live.values();
  await task.done;
  assert.deepEqual(await call("status", body), { status: "answered", reply: "already answered" });
  assert.ok(stoppedInFolder);
  assert.equal(ws.childWork.live.size, 0);
  assert.equal(ws.subagents.runs.size, 0);
  assert.equal(ws.chat(task.run.chatId).childWork, undefined);
  assert.ok(!existsSync(task.temporaryFolder));
});

test("only fixed provider failure categories reach status, persisted receipts and retries", async t => {
  const { ws, call } = setup(t);
  for (const [properties, expected] of [
    [{ status: 401 }, /sign in|access/i], [{ code: "BOTKINS_TURN_TIMEOUT" }, /timed out/i],
    [{ code: "BOTKINS_PROVIDER_EXIT" }, /disconnected|exited/i], [{ status: 413 }, /too large/i],
    [{ code: "BOTKINS_MODEL_HELD", hold: { kind: "quota" } }, /limit/i],
    [{ statusCode: 503 }, /service error/i],
    [{}, /provider.*start|start.*provider/i],
  ]) {
    const body = payload();
    ws.openSession = async () => {
      throw Object.assign(new Error("Do not forward: private prompt\n    at mock (/private/path:3:4)"), { name: "PrivateError", ...properties });
    };
    await call("submit", body);
    const result = await status(call, body);
    assert.equal(result.status, "failed");
    assert.match(result.error, expected);
    assert.doesNotMatch(result.error, /private|forward|mock|stack|\n/i);
    assert.deepEqual(await call("submit", body), result);
  }
  assert.doesNotMatch(JSON.stringify(ws.hostDispatch.persisted()), /private|forward|mock/i);
});

test("a crash after possible delivery never runs the same request twice", async t => {
  const gate = Promise.withResolvers(), entered = Promise.withResolvers();
  const { ws, call, dir } = setup(t, async () => { entered.resolve(); await gate.promise; return { data: { content: "late" } }; });
  const body = payload();
  await call("submit", body);
  const [task] = ws.hostDispatch.live.values();
  await entered.promise;
  try {
    const next = setup(t, undefined, dir);
    next.ws.resumeActive();
    assert.equal((await next.call("submit", body)).status, "failed");
    assert.equal(next.ws.active.size, 0);
    assert.equal(next.log.sent.length, 0);
  } finally {
    ws.hostDispatch.close();
    gate.resolve();
    await task.done;
  }
});

for (const side of ["source", "destination"]) {
  test(`Stop on the ${side} closes an unanswered Inbox request and wakes status`, async t => {
    const { ws, call, log } = setup(t, async (_id, _options, session) => {
      await session.config().interaction.onUserInputRequest({ question: "Which build?" });
      return { data: { content: "too late" } };
    });
    ws.interactions.detachAfter = 1;
    const asked = Promise.withResolvers();
    ws.events.once("request", asked.resolve);
    const body = payload();
    await call("submit", body);
    const [task] = ws.hostDispatch.live.values();
    const card = await asked.promise;
    await tick(15);
    assert.equal(ws.interactions.snapshot()[0]?.detached, undefined);
    assert.equal(card.ownerOnly, true);
    assert.throws(() => ws.interactions.respond(card.id, { action: "answer", value: "A" }, true, "member"), /owner/);
    assert.throws(() => ws.submit(card.chatId, "steer"), /new chat/);
    assert.equal(ws.snapshot().streams[card.chatId], "");
    const waiting = status(call, body);
    if (side === "source") await call("cancel", body);
    else await ws.stop(card.chatId);
    assert.deepEqual(await waiting, { status: "cancelled" });
    await task.done;
    assert.deepEqual(await call("submit", body), { status: "cancelled" });
    assert.deepEqual(ws.interactions.snapshot(), []);
    assert.throws(() => ws.interactions.respond(card.id, { action: "answer", value: "B" }), /closed/);
    assert.equal(ws.agentWork.running.size, 0);
    assert.equal(ws.active.size, 0);
    assert.equal(log.aborted.length, 1);
    assert.ok(!existsSync(task.temporaryFolder));
  });
}
