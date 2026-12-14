import assert from "node:assert/strict";
import test from "node:test";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import { fakeClient, tempDir } from "./fake-copilot.mjs";
import { Workspace } from "./starter.mjs";
import { until } from "./quiet-turns.mjs";
import { createExternalPrincipals, ownerActor } from "../desktop/external-agents/principals.mjs";
import { createInboxService, INBOX_DB } from "../desktop/external-inbox/service.mjs";
import { decide } from "../desktop/notify.mjs";
import { protectedRunIds } from "../desktop/workspace-prune.mjs";

const owner = ownerActor();
const all = { mode: "all" };
const grants = {
  bots: { view: all, send: all, receive: all, delegate: all },
  resources: { attachments: { mode: "all", actions: ["read", "write"] } },
};
function enroll(p, name = "Gus") {
  const { code } = p.createInvitation({ overrides: grants }, owner);
  const { token } = p.enroll(code, { name });
  return p.authenticate(token).caller;
}
const cmd = (type, fields) => ({ version: 1, idempotencyKey: randomUUID(), type, ...fields });
const request = (text, extra) => cmd("request", { text, ...extra });
const forbidden = { code: "FORBIDDEN" };

test("an explicit external mention sends just the owner's text without waking a local model", async t => {
  const fake = fakeClient();
  const ws = new Workspace(tempDir(t), fake.client, () => {});
  t.after(() => ws.close());
  const a = enroll(ws.inbox.principals);
  const chatId = ws.createChat("pip");
  const api = ws.inbox.service.external;
  await ws.send(chatId, "@external:Gus check this");
  assert.equal(fake.log.sent.length, 0);
  const [job] = api.available(a, "pip");
  assert.equal(job.message.text, "@Gus check this");
  assert.throws(() => ws.send(chatId, "@external:Gus more", { author: { memberId: "member" } }), /owner/);
  assert.equal(api.available(a, "pip").length, 1);
  answer(api, a, job);
  await until(() => ws.state.runs.some(r => r.inbox && r.status === "Completed"));
  assert.equal(fake.log.sent.length, 1);
  assert.equal(ws.state.runs[0].agentOrigin.name, "Gus");
});

test("group asks reach a granted external teammate once and only the sender handles the result", async t => {
  const seen = [];
  const fake = fakeClient(async (_id, _options, session) => {
    const [task] = ws.active.values();
    seen.push(task.speaker);
    if (!task.run.inbox) {
      const args = { teammate: "@Gus", message: "Check the draft" };
      const receipt = JSON.parse(await session.tool("ask_teammate", args));
      assert.equal(receipt.status, "pending");
    }
    return { data: { content: "Done" } };
  });
  const ws = new Workspace(tempDir(t), fake.client, () => {});
  t.after(() => ws.close());
  ws.state.settings.toolLoading = "always";
  const a = enroll(ws.inbox.principals);
  const id = ws.createGroupChat(["pip", "scout"]);
  const api = ws.inbox.service.external;
  const policy = { ...grants, resources: { chats: { mode: "selected", ids: [id], actions: ["read", "write"] } } };
  ws.inbox.principals.setPrincipalOverrides(a.principalId, policy, owner);
  await ws.send(id, "@Pip ask @Gus");
  const jobs = api.available(a, "pip");
  assert.equal(jobs.length, 1, ws.state.runs[0].detail);
  const ask = ws.state.runs[0].teamwork[0];
  assert.equal(ask.status, "waiting");
  answer(api, a, jobs[0]);
  await until(() => ws.state.runs.some(r => r.inbox && r.status === "Completed"));
  assert.deepEqual(seen, ["pip", "pip"]);
  assert.equal(ask.status, "answered");
  assert.equal(ask.reply, "@Pip finished");
  await ws.send(id, "@Pip ask @Gus again");
  assert.equal(api.available(a, "pip").length, 1);
  ws.inbox.principals.setPrincipalOverrides(a.principalId, grants, owner);
  ws.inbox.principals.setPrincipalOverrides(a.principalId, policy, owner);
  assert.deepEqual(api.available(a, "pip"), []);
});

test("Inbox knowledge reads respect live grants and omit private links and project paths", async t => {
  const results = [];
  const fake = fakeClient(async (_id, _options, session) => {
    results.push(JSON.parse(await session.tool("wiki_read", { path: "Shared.md" })));
    results.push(JSON.parse(await session.tool("inbox_project", { id })));
    ws.inbox.principals.setPrincipalOverrides(a.principalId, grants, owner);
    await assert.rejects(async () => session.tool("wiki_read", { path: "Shared.md" }));
    await assert.rejects(async () => session.tool("inbox_project", { id }));
    results.push("denied");
    return { data: { content: "Done" } };
  });
  const ws = new Workspace(tempDir(t), fake.client, () => {});
  t.after(() => ws.close());
  ws.state.settings.toolLoading = "always";
  const a = enroll(ws.inbox.principals);
  const id = ws.projects.create({ name: "Shared project" });
  ws.wiki.write("Shared.md", "# Shared\n");
  ws.wiki.write("Private.md", "# Private\n[Shared](Shared.md)\n");
  const read = id => ({ mode: "selected", ids: [id], actions: ["read"] });
  ws.inbox.principals.setPrincipalOverrides(a.principalId, { ...grants, resources: { wiki: read("Shared.md"), projects: read(id) } }, owner);
  ws.inbox.service.external.mutate(a, "pip", request("@Pip read the shared page"));
  await until(() => ws.state.runs[0]?.finished);
  assert.equal(results[0]?.title, "Shared", ws.state.runs[0].detail);
  assert.deepEqual(results[0].linkedFrom, []);
  assert.equal(results[1].name, "Shared project");
  assert.ok(!("folder" in results[1]));
  assert.equal(results[2], "denied");
});

test("send-only requests run once after restart and settle without publishing a reply", async t => {
  const dir = tempDir(t);
  const fake = fakeClient(async (_id, _options, session) => {
    assert.ok(!session.toolNames().includes("inbox_reply"));
    const file = JSON.parse(await session.tool("inbox_attachment", { attachmentId: job.attachmentIds[0] }));
    assert.equal(Buffer.from(file.base64, "base64").toString(), "inbound");
    return { data: { content: "local only" } };
  });
  let ws = new Workspace(dir, fake.client, () => {});
  t.after(() => ws.close());
  ws.state.settings.toolLoading = "always";
  const a = enroll(ws.inbox.principals);
  const { principalId } = a;
  ws.inbox.principals.setPrincipalOverrides(principalId, { ...grants, deny: { bots: { pip: ["receive", "view"] } } }, owner);
  const { external } = ws.inbox.service;
  const attachment = external.upload(a, "pip", Buffer.from("inbound"));
  const send = request("@Pip process", { attachments: [{ ...attachment, name: "note.txt", mediaType: "text/plain" }] });
  const job = external.mutate(a, "pip", send);
  assert.throws(() => external.read(a, "pip"), forbidden);
  ws.save();
  ws.close();
  ws = new Workspace(dir, fake.client, () => {});
  ws.resumeActive();
  const { host, external: api } = ws.inbox.service;
  assert.equal(host.pending().length, 1);
  await until(() => !host.pending().length, "send-only work settled locally");
  assert.equal(fake.log.sent.length, 1);
  ws.inbox.principals.setPrincipalOverrides(principalId, grants, owner);
  const user = ws.inbox.principals.authenticate(ws.inbox.principals.issueCredential(principalId, owner).token).caller;
  assert.deepEqual(api.mutate(user, "pip", send), job);
  ws.inbox.pump();
  assert.equal(api.get(user, "pip", job.requestId).state, "completed", ws.state.runs[0].detail);
  assert.deepEqual(api.read(user, "pip").events.filter(e => e.sender.kind === "bot" && e.message), []);
  assert.deepEqual(host.waitingTurns(), []);
  assert.equal(fake.log.sent.length, 1);
});

test("receive-only clients can read but cannot start work or accept a request that needs a return channel", async t => {
  const dir = tempDir(t);
  const fake = fakeClient();
  let ws = new Workspace(dir, fake.client, () => {});
  t.after(() => ws.close());
  const a = enroll(ws.inbox.principals);
  const { principalId } = a;
  const { external, host } = ws.inbox.service;
  const chatId = ws.createChat("pip");
  await ws.send(chatId, "Check the Inbox");
  const who = { principalId, botId: "pip", origin: { chatId, turnId: ws.state.runs[0].id, unattended: false } };
  const earlier = host.send(who, request("@Gus earlier"));
  ws.inbox.principals.setPrincipalOverrides(principalId, { ...grants, deny: { bots: { pip: ["send"] } } }, owner);
  assert.equal(external.read(a, "pip").events[0].message.text, "@Gus earlier");
  assert.deepEqual(external.available(a, "pip"), []);
  assert.equal(external.get(a, "pip", earlier.requestId).state, "cancelled");
  assert.throws(() => external.mutate(a, "pip", cmd("claim", { requestId: earlier.requestId })), forbidden);
  assert.throws(() => external.mutate(a, "pip", request("@Pip forbidden")), forbidden);
  assert.throws(() => host.send(who, request("@Gus must answer")), forbidden);
  assert.deepEqual(host.waitingTurns(), []);
  ws.close();
  ws = new Workspace(dir, fake.client, () => {});
  ws.inbox.principals.setPrincipalOverrides(principalId, grants, owner);
  ws.resumeActive();
  ws.inbox.pump();
  const user = ws.inbox.principals.authenticate(ws.inbox.principals.issueCredential(principalId, owner).token).caller;
  assert.deepEqual(ws.inbox.service.external.read(user, "pip").events.map(e => e.type), ["request", "cancel"]);
  assert.deepEqual(ws.inbox.waitingTurns(), []);
  assert.equal(fake.log.sent.length, 1);
});

test("reply access cannot expand after admission and is rechecked before publishing", async t => {
  const dir = tempDir(t);
  const held = Promise.withResolvers();
  const fake = fakeClient(async () => {
    await held.promise;
    return { data: { content: "private result" } };
  });
  let ws = new Workspace(dir, fake.client, () => {});
  t.after(() => { held.resolve(); ws.close(); });
  const a = enroll(ws.inbox.principals);
  const sendOnly = { ...grants, deny: { bots: { pip: ["receive"] } } };
  ws.inbox.principals.setPrincipalOverrides(a.principalId, sendOnly, owner);
  const first = ws.inbox.service.external.mutate(a, "pip", request("@Pip one way"));
  ws.close();
  ws = new Workspace(dir, fake.client, () => {});
  const p = ws.inbox.principals;
  p.setPrincipalOverrides(a.principalId, grants, owner);
  const user = p.authenticate(p.issueCredential(a.principalId, owner).token).caller;
  const { external, host } = ws.inbox.service;
  const second = external.mutate(user, "pip", request("@Pip two way"));
  ws.resumeActive();
  await until(() => fake.log.sent.length === 2);
  const work = host.pending();
  const one = work.find(item => item.ref.requestId === first.requestId);
  const two = work.find(item => item.ref.requestId === second.requestId);
  const reply = ({ ref, leaseId }) => host.respond(ref, cmd("reply", { requestId: ref.requestId, leaseId, text: "@Gus private" }));
  assert.throws(() => reply(one), forbidden);
  assert.ok(host.validate(two.ref).canReply);
  p.setPrincipalOverrides(a.principalId, sendOnly, owner);
  assert.throws(() => reply(two), forbidden);
  held.resolve();
  await until(() => !ws.active.size && !host.pending().length);
  p.setPrincipalOverrides(a.principalId, grants, owner);
  ws.inbox.pump();
  assert.ok([first, second].every(job => external.get(user, "pip", job.requestId).state === "completed"));
  assert.ok(external.read(user, "pip").events.every(e => e.sender.kind !== "bot" || !e.message));
  assert.equal(fake.log.sent.length, 2);
});

test("the service checks both directions, the actual attachment and its uploader across restarts", t => {
  const dataDir = tempDir(t);
  const principals = createExternalPrincipals({ dataDir });
  const a = enroll(principals), b = enroll(principals, "Pat");
  const open = () => createInboxService({ dataDir, principals, botName: id => id === "pip" ? "Pip" : "Scout" });
  let service = open();
  t.after(() => { service.close(); principals.close(); });
  const { external } = service;
  assert.throws(() => external.mutate(a, "pip", request("@Pippy hello")), /@Pip/);
  assert.throws(() => external.mutate(a, "pip", request("@Pip hi", { actor: "bot" })), { code: "INVALID_INPUT" });
  const bytes = Buffer.from("example");
  const attachments = [{ name: "note.txt", mediaType: "text/plain", ...external.upload(a, "pip", bytes) }];
  assert.throws(() => external.mutate(b, "pip", request("@Pip hi", { attachments })), /upload/i);
  assert.throws(() => external.mutate(a, "scout", request("@Scout hi", { attachments })), /upload/i);
  const job = external.mutate(a, "pip", request("@Pip read", { attachments }));
  const [file] = external.read(a, "pip").events[0].message.attachments;
  service.close();
  service = open();
  const read = caller => service.external.attachment(caller, "pip", job.eventId, file.attachmentId);
  assert.deepEqual(read(a).bytes, bytes);
  assert.throws(() => read(b), { code: "NOT_FOUND" });
  principals.setPrincipalOverrides(a.principalId, { ...grants, deny: { resources: { attachments: [file.attachmentId] } } }, owner);
  assert.throws(() => read(a), forbidden);
  principals.revokePrincipal(a.principalId, owner);
  assert.throws(() => service.external.read(a, "pip"), forbidden);
  assert.equal(service.host.pending().length, 0);
});

test("one quiet agent turn per request, with one real owner decision and a scoped reply", async t => {
  let decisions = 0;
  const fake = fakeClient(async () => {
    const [task] = ws.active.values();
    const decision = await ws.interactions.permission(ws.chat(task.run.chatId), task, { kind: "shell", label: "pwd", title: "Review command" });
    assert.ok(decision.allow);
    return { data: { content: "Here it is" } };
  });
  const ws = new Workspace(tempDir(t), fake.client, () => {});
  t.after(() => ws.close());
  ws.events.on("request", () => { decisions++; });
  const a = enroll(ws.inbox.principals);
  const api = ws.inbox.service.external;
  const send = request("@Pip please check");
  const job = api.mutate(a, "pip", send);
  assert.deepEqual(api.mutate(a, "pip", send), job);
  await until(() => ws.interactions.snapshot().length === 1, "one live approval");
  const [approval] = ws.interactions.snapshot();
  assert.equal(approval.kind, "permission");
  assert.ok(decide({ type: "request", request: approval }));
  ws.interactions.respond(approval.id, { action: "approve" });
  await until(() => api.get(a, "pip", job.requestId).state === "completed");
  const [run] = ws.state.runs;
  assert.equal(decisions, 1);
  assert.equal(run.agentOrigin.agentId, a.principalId);
  assert.equal(run.notify, false);
  assert.ok(!ws.chat(run.chatId).unread);
  assert.equal(decide({ type: "turn", run, chat: ws.chat(run.chatId) }), null);
  assert.throws(() => ws.retry(run.id), /Inbox/);
  assert.ok(!ws.snapshot().runs[0].inbox?.leaseId);
  assert.equal(ws.interactions.snapshot().length, 0);
  const result = api.read(a, "pip").events.at(-1);
  assert.equal(result.message.replyTo, job.requestMessageId);
  assert.equal(result.message.text, "@Gus Here it is");
});

function answer(api, user, { requestId }, type = "complete") {
  const { leaseId } = api.mutate(user, "pip", cmd("claim", { requestId }));
  api.mutate(user, "pip", cmd("acknowledge", { requestId, leaseId }));
  api.mutate(user, "pip", cmd("progress", { requestId, leaseId, text: "@Pip checking" }));
  const update = cmd(type, { requestId, leaseId, text: "@Pip finished" });
  const receipt = api.mutate(user, "pip", update);
  assert.deepEqual(api.mutate(user, "pip", update), receipt);
  return receipt;
}

test("offline results resume the exact originating turns in separate threads once, even across a missed acknowledgement", async t => {
  const dir = tempDir(t);
  const jobs = [];
  const fake = fakeClient(async (_id, _options, session) => {
    const [task] = ws.active.values();
    if (!task.run.inbox) {
      const args = { text: "@Gus check this", idempotencyKey: task.run.id };
      const job = await session.tool("inbox_send", args);
      jobs.push({ ...JSON.parse(job), parent: task.run.id });
    }
    return { data: { content: "Result" } };
  });
  let ws = new Workspace(dir, fake.client, () => {});
  t.after(() => ws.close());
  ws.state.settings.toolLoading = "always";
  const a = enroll(ws.inbox.principals);
  const chatId = ws.createChat("pip");
  await ws.send(chatId, "First");
  await ws.send(chatId, "Second");
  assert.equal(jobs.length, 2, ws.state.runs[0].detail);
  assert.notEqual(jobs[0].threadId, jobs[1].threadId);
  const { protectedIds } = protectedRunIds(ws);
  assert.ok(jobs.every(job => protectedIds.has(job.parent)));
  assert.equal(ws.active.size, 0);
  const api = ws.inbox.service.external;
  const receipts = jobs.toReversed().map(job => answer(api, a, job));
  ws.close();
  ws = new Workspace(dir, fake.client, () => {});
  ws.resumeActive();
  await until(() => ws.state.runs.filter(run => run.inbox && run.status === "Completed").length === 2);
  for (const job of jobs) {
    const run = ws.state.runs.find(run => run.inbox?.requestId === job.requestId);
    assert.equal(run.childOf, job.parent);
    assert.equal(run.chatId, chatId);
    assert.equal(run.inbox.threadId, job.threadId);
    assert.equal(run.inbox.eventId, receipts.find(r => r.requestId === job.requestId).eventId);
    assert.equal(run.notify, false);
  }
  // Reproduce a crash after saving the destination run but before acknowledging the wake.
  ws.close();
  const db = new DatabaseSync(join(dir, INBOX_DB));
  db.prepare("UPDATE events SET resume=1 WHERE eventId=?").run(receipts[0].eventId);
  db.close();
  ws = new Workspace(dir, fake.client, () => {});
  ws.inbox.pump();
  assert.equal(ws.inbox.service.host.pending().length, 0);
  assert.deepEqual(ws.inbox.waitingTurns(), []);
  assert.equal(fake.log.sent.length, 4);
});

test("pending cancellation, deletion and revoked queued work never start extra turns", async t => {
  const fake = fakeClient();
  const ws = new Workspace(tempDir(t), fake.client, () => {});
  t.after(() => ws.close());
  const a = enroll(ws.inbox.principals);
  const b = enroll(ws.inbox.principals, "Pat");
  const { external: api } = ws.inbox.service;
  const job = api.mutate(a, "pip", request("@Pip start"));
  const extra = api.mutate(a, "pip", request("@Pip again", { conversationId: job.conversationId }));
  api.mutate(a, "pip", cmd("cancel", { requestId: extra.requestId }));
  api.mutate(b, "pip", request("@Pip revoked"));
  ws.inbox.principals.revokePrincipal(b.principalId, owner);
  await until(() => api.get(a, "pip", job.requestId).state === "completed");
  const [run] = ws.state.runs;
  await ws.agents.deleteChat(run.chatId);
  assert.throws(() => api.mutate(a, "pip", request("@Pip stale", { threadId: job.threadId })), { code: "NOT_FOUND" });
  ws.inbox.pump();
  assert.equal(fake.log.sent.length, 1);
  assert.ok(!ws.state.chats.some(c => c.inboxConversation));
});

test("an expired acknowledged delivery reclaims its lease, reads the file and delegates under the original grants", async t => {
  const dir = tempDir(t);
  const calls = [];
  const fake = fakeClient(async (id, _options, session) => {
    const [task] = ws.active.values();
    if (id.includes("-team-")) {
      const [child] = ws.childWork.live.values();
      const seal = child.task.inboxProvenance;
      calls.push(ws.inbox.principals.readProvenance(seal).chain);
      assert.throws(() => ws.inbox.delegate(task.run, child.task, "pip"), forbidden);
      assert.throws(() => ws.inbox.delegate(task.run, child.task, "scout"), forbidden);
      return { data: { content: "scoped" } };
    }
    assert.ok(!session.toolNames().includes("inbox_send"));
    assert.ok(!session.toolNames().includes("session_read"));
    const read = JSON.parse(await session.tool("inbox_attachment", { attachmentId: job.attachmentIds[0] }));
    calls.push(Buffer.from(read.base64, "base64").toString());
    await session.tool("inbox_reply", { type: "progress", text: "@Gus working", idempotencyKey: "progress" });
    await assert.rejects(async () => session.tool("ask_teammate", { teammate: "Scout", message: "help" }), /@Scout/);
    const result = JSON.parse(await session.tool("ask_teammate", { teammate: "@Scout", message: "help" }));
    await session.tool("inbox_reply", { type: "reply", text: "@Gus " + result.reply, idempotencyKey: "reply" });
    return { data: { content: "done" } };
  });
  let ws = new Workspace(dir, fake.client, () => {});
  t.after(() => ws.close());
  ws.state.settings.toolLoading = "always";
  const a = enroll(ws.inbox.principals);
  const { external, host } = ws.inbox.service;
  const file = external.upload(a, "pip", Buffer.from("file contents"));
  const job = external.mutate(a, "pip", request("@Pip help", { attachments: [{ ...file, name: "a.txt", mediaType: "text/plain" }] }));
  const [{ ref }] = host.pending();
  const { leaseId } = host.respond(ref, cmd("claim", { requestId: job.requestId }));
  host.respond(ref, cmd("acknowledge", { requestId: job.requestId, leaseId }));
  ws.save();
  ws.close();
  const db = new DatabaseSync(join(dir, INBOX_DB));
  db.prepare("UPDATE requests SET leaseExpiresAt=0 WHERE requestId=?").run(job.requestId);
  db.close();
  ws = new Workspace(dir, fake.client, () => {});
  ws.resumeActive();
  const status = () => ws.inbox.service.host.wait(a.principalId, "pip", job.requestId);
  await until(() => ["failed", "completed"].includes(status().state));
  assert.equal(status().state, "completed", ws.state.runs[0].detail);
  assert.deepEqual(calls, ["file contents", ["scout"]]);
  assert.equal(fake.log.sent.length, 2);
  const user = ws.inbox.principals.authenticate(ws.inbox.principals.issueCredential(a.principalId, owner).token).caller;
  const { events } = ws.inbox.service.external.read(user, "pip");
  assert.deepEqual(events.map(e => e.type), ["request", "claim", "acknowledge", "claim", "progress", "reply", "complete"]);
  assert.ok(events.every(e => e.threadId === job.threadId && e.requestId === job.requestId));
  assert.equal(events.at(-2).message.text, "@Gus scoped");
});

test("cancelling an outbound request drops a pending reply; deleting its chat retires outstanding work", async t => {
  const fake = fakeClient();
  const ws = new Workspace(tempDir(t), fake.client, () => {});
  t.after(() => ws.close());
  const a = enroll(ws.inbox.principals);
  const { external, host } = ws.inbox.service;
  const chatId = ws.createChat("pip");
  await ws.send(chatId, "Talk to Gus");
  const who = { principalId: a.principalId, botId: "pip", origin: { chatId, turnId: ws.state.runs[0].id, unattended: false } };
  const job = host.send(who, request("@Gus first"));
  assert.throws(() => external.mutate(a, "pip", request("@Pip new request", { threadId: job.threadId })), forbidden);
  answer(external, a, job, "reply");
  const cancel = cmd("cancel", { requestId: job.requestId });
  assert.throws(() => host.cancel({ ...who, chatId: "other" }, cancel), { code: "NOT_FOUND" });
  host.cancel({ ...who, chatId }, cancel);
  assert.equal(host.pending().length, 0);
  const other = host.send(who, request("@Gus second"));
  answer(external, a, other);
  await ws.agents.deleteChat(chatId);
  ws.inbox.pump();
  assert.equal(host.pending().length, 0);
  assert.equal(fake.log.sent.length, 1);
});

test("a withdrawn send grant retires committed results before restart without dropping another agent's wake", async t => {
  const dir = tempDir(t);
  const fake = fakeClient();
  let ws = new Workspace(dir, fake.client, () => {});
  t.after(() => ws.close());
  const p = ws.inbox.principals;
  const a = enroll(p), b = enroll(p, "Pat");
  const chatId = ws.createChat("pip");
  await ws.send(chatId, "Check with both agents");
  const origin = { chatId, turnId: ws.state.runs[0].id, unattended: false };
  const { host, external } = ws.inbox.service;
  const send = (user, text) => host.send({ principalId: user.principalId, botId: "pip", origin }, request(text));
  const stale = send(a, "@Gus old");
  const valid = send(b, "@Pat current");
  answer(external, a, stale);
  answer(external, b, valid);
  p.setPrincipalOverrides(a.principalId, { ...grants, deny: { bots: { pip: ["send"] } } }, owner);
  ws.close();

  ws = new Workspace(dir, fake.client, () => {});
  ws.inbox.principals.setPrincipalOverrides(a.principalId, grants, owner);
  ws.resumeActive();
  await until(() => !ws.active.size && !ws.inbox.waitingTurns().length);
  assert.deepEqual(ws.state.runs.filter(r => r.inbox).map(r => r.inbox.requestId), [valid.requestId]);
  assert.equal(ws.inbox.service.host.wait(a.principalId, "pip", stale.requestId).state, "completed");
  assert.equal(fake.log.sent.length, 2);
});

test("permanent revocation releases terminal, partially answered and unanswered waits across restart", async t => {
  const dir = tempDir(t);
  const fake = fakeClient();
  let ws = new Workspace(dir, fake.client, () => {});
  t.after(() => ws.close());
  const a = enroll(ws.inbox.principals);
  const chatId = ws.createChat("pip");
  await ws.send(chatId, "Check with Gus");
  const turnId = ws.state.runs[0].id;
  const who = { principalId: a.principalId, botId: "pip", origin: { chatId, turnId, unattended: false } };
  const { host, external } = ws.inbox.service;
  answer(external, a, host.send(who, request("@Gus done")));
  answer(external, a, host.send(who, request("@Gus partial")), "reply");
  host.send(who, request("@Gus pending"));
  assert.equal(host.waitingTurns().length, 3);
  ws.inbox.principals.revokePrincipal(a.principalId, owner);
  ws.inbox.pump();
  assert.deepEqual(host.pending(), []);
  ws.close();
  ws = new Workspace(dir, fake.client, () => {});
  ws.resumeActive();
  ws.inbox.pump();
  assert.deepEqual(ws.inbox.waitingTurns(), []);
  assert.equal(fake.log.sent.length, 1);
});

test("startup retires a denied reply before access is restored, and accepts fresh work", async t => {
  const dir = tempDir(t);
  const fake = fakeClient();
  let ws = new Workspace(dir, fake.client, () => {});
  t.after(() => ws.close());
  const a = enroll(ws.inbox.principals);
  const chatId = ws.createChat("pip");
  await ws.send(chatId, "Check with Gus");
  const who = { principalId: a.principalId, botId: "pip", origin: { chatId, turnId: ws.state.runs[0].id, unattended: false } };
  const old = ws.inbox.service.host.send(who, request("@Gus before"));
  answer(ws.inbox.service.external, a, old);
  ws.close();
  const offline = createExternalPrincipals({ dataDir: dir });
  try { offline.setPrincipalOverrides(a.principalId, { ...grants, deny: { bots: { pip: ["send"] } } }, owner); }
  finally { offline.close(); }
  ws = new Workspace(dir, fake.client, () => {});
  ws.resumeActive();
  const p = ws.inbox.principals;
  p.setPrincipalOverrides(a.principalId, grants, owner);
  const { host, external } = ws.inbox.service;
  assert.deepEqual(host.waitingTurns(), []);
  const user = p.authenticate(p.issueCredential(a.principalId, owner).token).caller;
  const fresh = host.send(who, request("@Gus after", { threadId: old.threadId }));
  answer(external, user, fresh);
  await until(() => !ws.active.size && !host.waitingTurns().length);
  assert.deepEqual(ws.state.runs.filter(r => r.inbox).map(r => r.inbox.requestId), [fresh.requestId]);
});

for (const restart of [false, true]) {
  test(`revoked inbound work stays retired when send returns ${restart ? "after restart" : "immediately"}`, async t => {
    const dir = tempDir(t);
    const fake = fakeClient();
    let ws = new Workspace(dir, fake.client, () => {});
    t.after(() => ws.close());
    const a = enroll(ws.inbox.principals);
    const b = enroll(ws.inbox.principals, "Pat");
    const sendOnly = { ...grants, deny: { bots: { pip: ["receive", "view"] } } };
    ws.inbox.principals.setPrincipalOverrides(b.principalId, sendOnly, owner);
    const original = request("@Pip old");
    const stale = ws.inbox.service.external.mutate(a, "pip", original);
    const valid = ws.inbox.service.external.mutate(b, "pip", request("@Pip unrelated"));
    assert.equal(ws.inbox.service.host.pending().length, 2);
    const denied = { ...grants, deny: { bots: { pip: ["send"] } } };
    if (restart) {
      ws.close();
      const offline = createExternalPrincipals({ dataDir: dir });
      try { offline.setPrincipalOverrides(a.principalId, denied, owner); }
      finally { offline.close(); }
      ws = new Workspace(dir, fake.client, () => {});
      ws.resumeActive();
    } else {
      ws.inbox.principals.setPrincipalOverrides(a.principalId, denied, owner);
    }
    // No pump or pending read between withdrawal and restoration.
    const p = ws.inbox.principals;
    p.setPrincipalOverrides(a.principalId, grants, owner);
    const user = restart ? p.authenticate(p.issueCredential(a.principalId, owner).token).caller : a;
    const { host, external } = ws.inbox.service;
    assert.deepEqual(external.mutate(user, "pip", original), stale);
    const fresh = external.mutate(user, "pip", request("@Pip fresh", { threadId: stale.threadId }));
    await until(() => !host.pending().length && !ws.active.size);
    assert.deepEqual(ws.state.runs.map(r => r.inbox.requestId).sort(), [valid.requestId, fresh.requestId].sort());
    assert.equal(fake.log.sent.length, 2);
    assert.equal(external.get(user, "pip", stale.requestId).state, "declined");
    const history = external.read(user, "pip").events.filter(e => e.requestId === stale.requestId);
    assert.deepEqual(history.map(e => e.type), ["request", "decline"]);
    assert.equal(history[1].message, undefined);
    assert.equal(external.get(user, "pip", fresh.requestId).state, "completed");
  });
}

test("a revoked bot grant stops active delivery and a denied helper cannot return a result", async t => {
  const held = Promise.withResolvers();
  const fake = fakeClient(async () => { await held.promise; return { data: { content: "late" } }; });
  const ws = new Workspace(tempDir(t), fake.client, () => {});
  t.after(() => { held.resolve(); ws.close(); });
  const p = ws.inbox.principals;
  const a = enroll(p);
  const { external } = ws.inbox.service;
  const job = external.mutate(a, "pip", request("@Pip check"));
  await until(() => fake.log.sent.length === 1);
  await new Promise(resolve => setImmediate(resolve));
  const [task] = ws.active.values();
  const inboxProvenance = ws.inbox.delegate(task.run, task, "scout");
  p.setPrincipalOverrides(a.principalId, { ...grants, deny: { bots: { scout: ["delegate"] } } }, owner);
  assert.throws(() => ws.inbox.validate(task.run, { inboxProvenance }), forbidden);
  p.setPrincipalOverrides(a.principalId, { ...grants, deny: { bots: { pip: ["send"] } } }, owner);
  await until(() => task.stopped, "grant change stopped the active request");
  held.resolve();
  await task.done;
  p.setPrincipalOverrides(a.principalId, grants, owner);
  assert.equal(external.get(a, "pip", job.requestId).state, "failed");
  assert.deepEqual(ws.inbox.service.host.pending(), []);
  assert.ok(!external.read(a, "pip").events.some(e => e.message?.text.includes("late")));
});

test("a busy chat holds follow-ups in order without merging them or waking for cancelled work", async t => {
  const held = Promise.withResolvers();
  const fake = fakeClient(async () => { await held.promise; return { data: { content: "done" } }; });
  const ws = new Workspace(tempDir(t), fake.client, () => {});
  t.after(() => { held.resolve(); ws.close(); });
  const a = enroll(ws.inbox.principals);
  const api = ws.inbox.service.external;
  const first = api.mutate(a, "pip", request("@Pip start"));
  await until(() => fake.log.sent.length === 1);
  const second = api.mutate(a, "pip", request("@Pip next", { threadId: first.threadId }));
  const third = api.mutate(a, "pip", request("@Pip last", { conversationId: first.conversationId }));
  ws.inbox.pump();
  assert.equal(api.get(a, "pip", second.requestId).state, "pending");
  assert.equal(ws.queues.size, 0);
  const [active] = ws.active.values();
  api.mutate(a, "pip", cmd("cancel", { requestId: first.requestId }));
  await until(() => active.stopped, "cancelled the first request");
  held.resolve();
  await until(() => api.get(a, "pip", third.requestId).state === "completed");
  assert.equal(api.get(a, "pip", first.requestId).state, "cancelled");
  assert.equal(api.get(a, "pip", second.requestId).state, "completed");
  assert.deepEqual(ws.state.runs.map(r => r.inbox.requestId), [third.requestId, second.requestId, first.requestId]);
  assert.equal(new Set(ws.state.runs.map(r => r.chatId)).size, 1);
});
