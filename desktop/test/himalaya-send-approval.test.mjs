import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { accountToml, configPath, himalayaPath, mailSettings, PASSWORD_ENV, passwordCommand, serverArgs, writeAccount } from "../desktop/himalaya.mjs";
import { serverKey, VIEW_MIME } from "../desktop/mcp-apps.mjs";
import { controlApi } from "../desktop/terminal/control.mjs";
import { Workspace } from "./starter.mjs";
import { RecipientGrants } from "../desktop/recipient-grants.mjs";

const ACCOUNT = "sender@example.test";
const PASSWORD = "synthetic-mail-password-not-for-display";
const MESSAGE = `From: ${ACCOUNT}\nTo: first@example.test\nCc: second@example.test\nBcc: third@example.test\nSubject: Fixture update\n\nThe exact message.`;
const URI = "ui://mail-fixture/outbox";
const tool = (name, annotations = {}) => ({ name, annotations, inputSchema: { type: "object" } });
const READ = tool("envelope_list", { readOnlyHint: true });
const SEND = tool("message_send", { openWorldHint: true });
const DUAL_USE = ["message_compose", "message_reply", "message_forward", "message_add"].map((name) => tool(name, { openWorldHint: true }));
const VACATION = tool("vacation_set", { openWorldHint: true });
const ORGANIZE = tool("flag_add");
const argsOf = (message = MESSAGE) => ({ "message-raw": [message] });

function fixture(t, { send = true, organize = false } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-himalaya-approval-"));
  const ws = new Workspace(dir, () => { throw new Error("No provider in the mail fixture"); }, () => {}, {
    recipientGrants: new RecipientGrants({ dir }),
  });
  const serverId = "11111111-1111-4111-8111-111111111111";
  const path = configPath(dir, "owner", serverId);
  const writeConfig = (email = ACCOUNT) => writeAccount(path, accountToml(mailSettings({
    provider: "other", email, imap: "imap.example.test:993", smtp: "smtp.example.test:465",
  }), passwordCommand()));
  writeConfig();
  ws.integrations.saveServer({
    app: "himalaya", enabled: true, name: "mail-fixture", type: "stdio", person: "owner",
    command: himalayaPath(dir), args: serverArgs(path, { send, organize }), env: { [PASSWORD_ENV]: PASSWORD },
  }, { id: serverId });
  const server = ws.integrations.server(serverId);
  const listed = [READ, SEND, ...DUAL_USE, VACATION, ORGANIZE];
  const calls = [];
  let beforeDispatch = () => {};
  let callFailure = null;
  // No mail driver, child process or network. This is the only upstream the host can call.
  ws.mcpApps.connect = (record) => ({
    key: serverKey(record), list: listed, used: Date.now(), closed: false,
    async tools() { return this.list = listed; },
    async call(name, args, { beforeSend } = {}) {
      await beforeDispatch();
      beforeSend?.();
      calls.push({ name, args: structuredClone(args) });
      if (callFailure) throw callFailure;
      return { content: [{ type: "text", text: "fixture receipt" }] };
    },
    async read() { return { contents: [{ uri: URI, mimeType: VIEW_MIME, text: "<p>Fixture</p>" }] }; },
    async close() { this.closed = true; },
  });
  ws.mcpApps.catalog.replace(ws.mcpApps.identity(server), listed);
  const bot = ws.state.bots[0];
  const chat = ws.chat(ws.createChat(bot.id));
  chat.approval = "ask";
  ws.peopleOf = () => ({ invited: [] });
  const run = { id: "run-fixture", chatId: chat.id, status: "Working" };
  const task = { run, stopped: false };
  ws.state.runs.unshift(run);
  ws.active.set(chat.id, task);
  t.after(async () => {
    ws.interactions.cancel(chat.id);
    await ws.mcpApps.close();
    ws.connects.close();
    ws.active.delete(chat.id);
    rmSync(dir, { recursive: true, force: true });
  });
  const invoke = (def, args) => ws.mcpApps.invoke({ bot, chat, run, task }, server, def, args);
  const card = async () => {
    await ws.mcpApps.card({ chat, run, server, upstream: ws.mcpApps.upstream(server), tool: READ, uri: URI, args: {}, result: {}, text: "Fixture" });
    return (name, args, options) => ws.mcpApps.callTool(chat.id, run.mcpApps.at(-1).id, name, args, options);
  };
  return { ws, bot, chat, run, task, server, path, calls, invoke, card, writeConfig,
    beforeDispatch: (fn) => (beforeDispatch = fn), failCall: (error) => (callFailure = error) };
}

async function nextApproval(ws, call) {
  const controller = new AbortController();
  const requested = once(ws.events, "request", { signal: controller.signal }).then(([view]) => view);
  const outcome = Promise.resolve().then(call);
  // Fail fast on the unfixed path, which reaches the fake upstream without a request.
  const view = await Promise.race([requested, outcome.then(() => null)]).finally(() => controller.abort());
  assert.equal(view?.kind, "permission", "the host must ask before dispatch");
  return { view, outcome };
}

const approve = (ws, view) => ws.interactions.respond(view.id, { action: "approve", reviewed: true }, true, "owner", { local: true });

test("the managed mail server stays off the native harness, including with no catalog rows", async (t) => {
  const { ws, bot, chat, run, task, server } = fixture(t);
  assert.equal(Object.hasOwn(ws.integrations.serversFor(bot), server.name), false);
  const routed = await ws.mcpApps.prepare(bot, { routeAll: false });
  assert.equal(routed.get(server.name)?.server, server);
  const read = ws.mcpApps.tools(bot, chat, run, task, routed).find((item) => item.name.endsWith("__envelope_list"));
  assert.equal(await read.handler({}), "fixture receipt");
  ws.mcpApps.catalog.remove(server.id);
  assert.equal(Object.hasOwn(ws.integrations.serversFor(bot), server.name), false);
});

test("Ask reviews the exact message and all targets, never a blanket remembered tool permission", async (t) => {
  const { ws, chat, server, calls, invoke } = fixture(t);
  const pending = await nextApproval(ws, () => invoke(SEND, argsOf()));
  const { view, outcome } = pending;
  assert.equal(calls.length, 0);
  assert.equal(view.review, true);
  assert.equal(Boolean(view.remember), false);
  assert.match(view.detail, /sender@example\.test/);
  assert.match(view.detail, /To: first@example\.test/);
  assert.match(view.detail, /Cc: second@example\.test/);
  assert.match(view.detail, /Bcc: third@example\.test/);
  assert.match(view.detail, /The exact message\./);
  assert.equal(JSON.stringify(view).includes(PASSWORD), false);
  const terminal = controlApi({ runtime: { workspace: ws, handlers: {} } });
  await assert.rejects(terminal["chat.respond"]([view.id, { action: "approve" }, { agreed: true, reviewed: true }]), /review.*in the app/i);
  assert.throws(() => ws.interactions.respond(view.id, { action: "approve", reviewed: true }), /owner|app/i);
  assert.throws(() => ws.interactions.respond(view.id, { action: "approve", reviewed: true }, true, "member-fixture", { device: "paired-fixture" }), /owner/i);
  assert.throws(() => ws.interactions.respond(view.id, { action: "approve" }, true, "owner", { local: true }), /review|read first/i);
  assert.throws(() => ws.interactions.respond(view.id, { action: "remember", reviewed: true }, true, "owner", { local: true }), /remember|one.time/i);
  approve(ws, view);
  assert.equal(await outcome, "fixture receipt");
  assert.deepEqual(calls, [{ name: SEND.name, args: argsOf() }]);

  chat.approval = "ask";
  chat.approvals = [createHash("sha256").update(JSON.stringify(["mcp", server.name, SEND.name])).digest("hex")];
  const next = await nextApproval(ws, () => invoke(SEND, argsOf()));
  assert.notEqual(next.view.id, view.id);
  assert.throws(() => approve(ws, view), /closed/i);
  ws.interactions.respond(next.view.id, { action: "deny" }, true, "owner", { device: "paired-fixture" });
  await assert.rejects(next.outcome, /didn't allow/i);
  assert.equal(calls.length, 1);
});

const one = () => argsOf(`From: ${ACCOUNT}\nTo: first@example.test\nSubject: One\n\nHello.`);

test("Approve all sends through the normal policy, including an authorized task, without a prompt", async (t) => {
  const { ws, chat, run, task, invoke, calls } = fixture(t);
  chat.approval = "all";
  ws.events.on("request", () => assert.fail("unexpected prompt under Approve all"));
  assert.equal(await invoke(SEND, argsOf()), "fixture receipt");
  run.taskId = "task-fixture";
  task.unattended = true;
  assert.equal(await invoke(SEND, one()), "fixture receipt");
  assert.equal(calls.length, 2);
  assert.equal(ws.recipientGrants.list().length, 0);
  const audit = ws.recipientGrants.audit({ connector: "himalaya" });
  assert.equal(audit.filter(row => row.outcome === "allowed_by_mode").length, 4);
  assert.ok(!JSON.stringify(audit).includes("The exact message"));
});

test("a remembered mail recipient covers only that bot, account and complete envelope", async (t) => {
  const { ws, chat, invoke, calls, bot } = fixture(t);
  chat.approval = "read";
  const { view, outcome } = await nextApproval(ws, () => invoke(SEND, one()));
  assert.equal(view.recipientGrant, true);
  assert.equal(view.recipient, "first@example.test");
  assert.equal(view.connector, "himalaya");
  assert.ok(view.account);
  assert.throws(() => ws.interactions.respond(view.id, { action: "remember" }, true, "owner", { local: true }), /review|read first/i);
  ws.interactions.respond(view.id, { action: "remember", reviewed: true }, true, "owner", { local: true });
  assert.equal(await outcome, "fixture receipt");
  const [grant] = ws.recipientGrants.list();
  assert.equal(grant.botId, bot.id);
  assert.equal(grant.account, view.account);
  assert.equal(await invoke(SEND, one()), "fixture receipt");
  const pending = await nextApproval(ws, () => invoke(SEND, argsOf()));
  assert.equal(Boolean(pending.view.remember), false);
  ws.interactions.respond(pending.view.id, { action: "deny" });
  await assert.rejects(pending.outcome, /didn't allow/i);
  assert.equal(calls.length, 2);
});

test("mode and scoped grants are rechecked immediately before dispatch", async (t) => {
  for (const kind of ["mode", "grant"]) await t.test(kind, async (t) => {
    const { ws, chat, beforeDispatch, invoke, calls } = fixture(t);
    if (kind === "mode") chat.approval = "all";
    else {
      const { view, outcome } = await nextApproval(ws, () => invoke(SEND, one()));
      ws.interactions.respond(view.id, { action: "remember", reviewed: true }, true, "owner", { local: true });
      await outcome;
    }
    beforeDispatch(() => {
      if (kind === "mode") chat.approval = "ask";
      else ws.recipientGrants.revoke(ws.recipientGrants.list()[0].id);
    });
    await assert.rejects(invoke(SEND, one()), /no longer|changed|again/i);
    assert.equal(calls.length, kind === "mode" ? 0 : 1);
  });
});

test("Assisted asks for a new recipient, and grants do not transfer across bots or accounts", async (t) => {
  const { ws, bot, chat, invoke, calls } = fixture(t);
  chat.approval = "assisted";
  const { view, outcome } = await nextApproval(ws, () => invoke(SEND, one()));
  ws.interactions.respond(view.id, { action: "deny" });
  await assert.rejects(outcome, /didn't allow/i);
  const grant = { botId: bot.id, botName: bot.name, channel: "email", connector: "himalaya", account: view.account, recipient: "first@example.test" };
  ws.recipientGrants.set({ ...grant, botId: "another-bot" });
  ws.recipientGrants.set({ ...grant, account: "another-account" });
  const again = await nextApproval(ws, () => invoke(SEND, one()));
  ws.interactions.respond(again.view.id, { action: "deny" });
  await assert.rejects(again.outcome, /didn't allow/i);
  assert.equal(calls.length, 0);
  for (const recipient of ["first@example.test", "second@example.test", "third@example.test"]) ws.recipientGrants.set({ ...grant, recipient });
  assert.equal(await invoke(SEND, argsOf()), "fixture receipt");
  assert.equal(calls.length, 1);
});

test("the effective mode overrides a raw Approve all, and a stale review cannot save a grant", async (t) => {
  const { ws, chat, invoke, calls, writeConfig } = fixture(t);
  chat.approval = "all";
  ws.effectiveApproval = () => "ask";
  const { view, outcome } = await nextApproval(ws, () => invoke(SEND, one()));
  writeConfig("someone-else@example.test");
  ws.interactions.respond(view.id, { action: "remember", reviewed: true }, true, "owner", { local: true });
  await assert.rejects(outcome, /changed|verified/i);
  assert.equal(ws.recipientGrants.list().length, 0);
  assert.equal(calls.length, 0);
});

test("a managed app never silently sends on behalf of a member under the owner's Approve all", async (t) => {
  const { ws, chat, invoke, calls } = fixture(t);
  chat.approval = "all";
  ws.accessForTurn = () => ({ member: true, mcp: true });
  const { view, outcome } = await nextApproval(ws, () => invoke(SEND, one()));
  assert.equal(Boolean(view.remember), false);
  ws.interactions.respond(view.id, { action: "deny" });
  await assert.rejects(outcome, /didn't allow/i);
  assert.equal(calls.length, 0);
});

test("implicit sends and vacation replies cannot bypass the host, but drafts and organize still work", async (t) => {
  const { calls, invoke, card, chat } = fixture(t, { organize: true });
  chat.approval = "all";
  const viaCard = await card();
  for (const item of DUAL_USE) {
    for (const flag of ["send", "no-save"]) {
      await assert.rejects(invoke(item, { [flag]: true }), /message_send/i);
      await assert.rejects(viaCard(item.name, { [flag]: true }, { approved: true }), /message_send|from.*chat/i);
    }
  }
  await assert.rejects(invoke(VACATION, {}), /automatic|vacation/i);
  await assert.rejects(viaCard(VACATION.name, {}, { approved: true }), /automatic|vacation/i);
  for (const options of [{}, { approved: true }]) {
    await assert.rejects(viaCard(SEND.name, argsOf(), options), /from.*chat|host approval/i);
  }
  assert.equal(calls.length, 0);
  assert.equal(await invoke(DUAL_USE[0], {}), "fixture receipt");
  assert.equal(await invoke(ORGANIZE, {}), "fixture receipt");
  assert.ok((await viaCard(READ.name, {})).result);
  assert.deepEqual(calls.map(({ name }) => name), ["message_compose", "flag_add", "envelope_list"]);
});

test("Send off and read-only workers still deny mail under Approve all", async (t) => {
  const { ws, chat, server, path, calls, invoke } = fixture(t, { send: false });
  chat.approval = "all";
  assert.equal(server.args.includes("--allow-send"), false);
  await assert.rejects(invoke(SEND, argsOf()), /Send is off/i);
  ws.integrations.setServerArgs(server.id, serverArgs(path, { send: true }));
  chat.readOnlyWorker = true;
  await assert.rejects(invoke(SEND, argsOf()), /read.only|allowed|attended/i);
  assert.equal(ws.interactions.snapshot().length, 0);
  assert.equal(calls.length, 0);
  assert.equal(await invoke(READ, {}), "fixture receipt");
});

test("a send with unreviewable recipients or a saved secret stops before an approval is shown", async (t) => {
  const { ws, calls, invoke } = fixture(t);
  await assert.rejects(invoke(SEND, argsOf(MESSAGE.replace("first@example.test", "Contacts group"))), /address|recipient/i);
  const error = await invoke(SEND, argsOf(MESSAGE + " " + PASSWORD)).catch((e) => e);
  assert.ok(error instanceof Error);
  assert.equal(String(error).includes(PASSWORD), false);
  assert.match(error.message, /secret|credential/i);
  assert.equal(ws.interactions.snapshot().length, 0);
  assert.equal(calls.length, 0);
});

test("the preview follows Himalaya's inline message grammar and shows all folded recipients", async (t) => {
  const { ws, calls, invoke } = fixture(t);
  const parts = [String.raw`From: Sender <sender@example.test>\r\nTo: One <first@example.test>,\n  other@example.test\n\nHello`, "everyone."];
  const { view, outcome } = await nextApproval(ws, () => invoke(SEND, { "message-raw": parts }));
  assert.match(view.detail, /To: first@example\.test, other@example\.test\n/);
  assert.match(view.detail, /Hello everyone\.$/);
  approve(ws, view);
  await outcome;
  assert.deepEqual(calls, [{ name: SEND.name, args: { "message-raw": [parts.join(" ")] } }]);
});

test("a noncanonical launch cannot get an account-bound approval", async (t) => {
  const { ws, server, calls, invoke } = fixture(t);
  ws.integrations.setServerArgs(server.id, [...server.args, "--json"]);
  const controller = new AbortController();
  const requested = once(ws.events, "request", { signal: controller.signal }).then(() => assert.fail("an unverified account must not ask"));
  await assert.rejects(Promise.race([requested, invoke(SEND, argsOf())]).finally(() => controller.abort()), /couldn't be verified/i);
  assert.equal(ws.interactions.snapshot().length, 0);
  assert.equal(calls.length, 0);
});

test("changing the config or revoking and restoring Send invalidates a pending approval", async (t) => {
  for (const variant of ["config", "send", "enabled"]) {
    await t.test(variant, async (t) => {
      const { ws, calls, server, path, writeConfig, invoke } = fixture(t);
      const { view, outcome } = await nextApproval(ws, () => invoke(SEND, argsOf()));
      if (variant === "config") writeConfig("changed@example.test");
      if (variant === "send") {
        ws.integrations.setServerArgs(server.id, serverArgs(path));
        ws.integrations.setServerArgs(server.id, serverArgs(path, { send: true }));
      }
      if (variant === "enabled") {
        ws.integrations.setServerEnabled(server.id, false);
        ws.integrations.setServerEnabled(server.id, true);
      }
      approve(ws, view);
      await assert.rejects(outcome, /changed|allow|again/i);
      assert.equal(calls.length, 0);
    });
  }
});

test("a pending decision is bound to an immutable snapshot and a failed dispatch is not tried again", async (t) => {
  const { ws, calls, invoke, failCall } = fixture(t);
  const args = argsOf();
  const { view, outcome } = await nextApproval(ws, () => invoke(SEND, args));
  args["message-raw"][0] = MESSAGE.replace("first@example.test", "changed@example.test");
  failCall(Object.assign(new Error("Synthetic connection loss before dispatch"), { mcpDrop: "unsent" }));
  approve(ws, view);
  await assert.rejects(outcome, /unreachable|connection/i);
  assert.deepEqual(calls, [{ name: SEND.name, args: argsOf() }]);
});

test("Stop during the last transport wait prevents an approved send", async (t) => {
  const { ws, task, calls, invoke, beforeDispatch } = fixture(t);
  beforeDispatch(() => { task.stopped = true; });
  const { view, outcome } = await nextApproval(ws, () => invoke(SEND, argsOf()));
  approve(ws, view);
  await assert.rejects(outcome, /active|stopped/i);
  assert.equal(calls.length, 0);
});
