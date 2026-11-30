// Channel Hooks as notification destinations for routines and workflow Notification steps ("channel-notify-v1").
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import { authorize, filterParts } from "../desktop/link/team.mjs";
import { cleanNotifyChannels, onlyKeepsNotifyChannels } from "../desktop/channels/types.mjs";
import { CHANNEL_NOTIFY } from "../desktop/routines.mjs";
import { CAPABILITIES } from "../desktop/runtime.mjs";

const NY = "America/New_York";
const T0 = Date.UTC(2026, 10, 17, 12);
const DAILY = { kind: "daily", time: "09:00" };

function fakeAdapter({ fail = false } = {}) {
  const sent = [];
  let onMessage = null;
  return {
    sent,
    deliver: (event) => onMessage(event),
    factory: () => ({
      capabilities: { maxLength: 4000, markdownFlavor: "plain", threads: true, files: false },
      async start(ctx) {
        onMessage = ctx.onMessage;
        ctx.onStatus({ state: "connected", detail: "" });
      },
      async stop() {},
      async send(msg) {
        if (fail) throw new Error("imsg node offline");
        sent.push(msg);
        return { ok: true };
      },
      async test() {
        return { ok: true, detail: "" };
      },
    }),
  };
}

function setup(t, { reply = "Inbox: 3 new from today." } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-channel-notify-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const handlers = new Set();
  let count = 0;
  const session = {
    on: (handler) => (handlers.add(handler), () => handlers.delete(handler)),
    emit: (event) => handlers.forEach((handler) => handler(event)),
    disconnect: async () => {},
    abort: async () => {},
    send: async () => {
      const messageId = "m:" + ++count;
      session.emit({ type: "user.message", id: messageId, data: { messageId } });
      session.emit({ type: "assistant.message", data: { originatingMessageId: messageId, content: reply } });
      session.emit({ type: "session.idle", data: { mode: "interactive" } });
      return messageId;
    },
  };
  const client = async () => ({ createSession: async () => session, resumeSession: async () => session, deleteSession: async () => {} });
  const ws = new Workspace(dir, client, () => {}, () => ({ kind: "reject" }));
  return { ws, r: ws.panels.routines, botId: ws.state.bots[0].id };
}

async function waitFor(predicate, ms = 4000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const value = predicate();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
  throw new Error("Timed out");
}

/** A Telegram connection with Alice paired (DM "dm-alice") and the group "grp-1" listed. */
async function connected(ws, botId, opts) {
  const fake = fakeAdapter(opts);
  ws.channels.registerAdapter("telegram", fake.factory);
  const conn = await ws.channels.add({ kind: "telegram", label: "Home TG", botId, secrets: { botToken: "000000000:TEST_TOKEN_NOTIFY" } });
  const first = await fake.deliver({ conversationId: "dm-alice", sender: { id: "user-alice", display: "Alice" }, isDirect: true, text: "hi" });
  await ws.channels.pairApprove(first.code, conn.id);
  await ws.channels.setPolicy(conn.id, { groups: { enabled: true, mode: "mention", channels: ["grp-1"] } });
  fake.sent.length = 0;
  return { conn, fake };
}

test("the capability is advertised", () => {
  assert.equal(CHANNEL_NOTIFY, "channel-notify-v1");
  assert.ok(CAPABILITIES.includes(CHANNEL_NOTIFY));
});

test("destination lists are cleaned to their shape, deduped and capped", () => {
  assert.deepEqual(cleanNotifyChannels(null), []);
  assert.deepEqual(
    cleanNotifyChannels([{ connectionId: "c", conversationId: "x" }, { connectionId: "c", conversationId: "x" }, { connectionId: "", conversationId: "y" }, "junk"]),
    [{ connectionId: "c", conversationId: "x" }],
  );
  assert.throws(() => cleanNotifyChannels("nope"), /list/);
  assert.throws(() => cleanNotifyChannels(Array.from({ length: 11 }, (_, i) => ({ connectionId: "c", conversationId: "x" + i }))), /at most 10/);
  assert.equal(onlyKeepsNotifyChannels([{ connectionId: "c", conversationId: "a" }], []), true);
  assert.equal(onlyKeepsNotifyChannels([], [{ connectionId: "c", conversationId: "a" }]), false);
});

test("destinations are only the conversations a connection serves; an unapproved one is refused", async (t) => {
  const { ws, r, botId } = setup(t);
  const { conn } = await connected(ws, botId);
  const list = ws.channels.notifyDestinations();
  assert.deepEqual(
    list.map((d) => [d.type, d.conversationId, d.display]),
    [["dm", "dm-alice", "Alice"], ["group", "grp-1", "grp-1"]],
  );
  assert.throws(
    () => r.create({ botId, name: "Inbox", prompt: "Check", cadence: DAILY, timezone: NY, notifyChannels: [{ connectionId: conn.id, conversationId: "dm-mallory" }] }, T0),
    /isn't an approved conversation/,
  );
  assert.throws(
    () => r.create({ botId, name: "Inbox", prompt: "Check", cadence: DAILY, timezone: NY, notifyChannels: [{ connectionId: "nope", conversationId: "dm-alice" }] }, T0),
    /Unknown channel connection/,
  );
  // A team member never picks a channel destination, even an approved one.
  assert.throws(
    () => r.create({ botId, name: "Inbox", prompt: "Check", cadence: DAILY, timezone: NY, notifyChannels: [{ connectionId: conn.id, conversationId: "dm-alice" }] }, T0, "m_bob"),
    /Only the computer's owner/,
  );
});

test("a finished routine sends its result to its channel destinations, and the audit log records it", async (t) => {
  const { ws, r, botId } = setup(t);
  const { conn, fake } = await connected(ws, botId);
  const id = r.create({ botId, name: "Inbox", prompt: "Check", cadence: DAILY, timezone: NY, notifyChannels: [{ connectionId: conn.id, conversationId: "dm-alice" }, { connectionId: conn.id, conversationId: "grp-1" }] }, T0);
  assert.deepEqual(r.view(ws.chat(id), ws.chat(id).schedules[0]).notifyChannelsSummary, ["Home TG: Alice", "Home TG: grp-1"]);
  await r.run(id);
  await waitFor(() => fake.sent.length === 2);
  assert.deepEqual(fake.sent.map((m) => m.conversationId), ["dm-alice", "grp-1"]);
  assert.match(fake.sent[0].text, /Inbox/);
  assert.match(fake.sent[0].text, /3 new from today/);
  const run = ws.state.runs.find((item) => item.chatId === id);
  await waitFor(() => run.channelNotifications?.length === 2);
  assert.ok(run.channelNotifications.every((result) => result.ok));
  const sentLines = ws.channels.logs(conn.id).filter((entry) => entry.decision === "notify_sent");
  assert.equal(sentLines.length, 2);
  // Metadata only: no message text in the audit log.
  assert.ok(!JSON.stringify(ws.channels.logs(conn.id)).includes("3 new from today"));
});

test("a paused connection, quiet hours and a quiet routine send nothing", async (t) => {
  const { ws, r, botId } = setup(t);
  const { conn, fake } = await connected(ws, botId);
  const target = [{ connectionId: conn.id, conversationId: "dm-alice" }];
  const id = r.create({ botId, name: "Inbox", prompt: "Check", cadence: DAILY, timezone: NY, notifyChannels: target }, T0);

  await ws.channels.pause(conn.id);
  await r.run(id);
  const paused = await waitFor(() => ws.state.runs.find((run) => run.chatId === id && run.channelNotifications?.length));
  assert.equal(paused.channelNotifications[0].reason, "paused");
  assert.equal(fake.sent.length, 0);
  assert.ok(ws.channels.logs(conn.id).some((entry) => entry.decision === "notify_skipped" && entry.reason === "paused"));

  await ws.channels.resume(conn.id);
  ws.state.settings.notifications = { ...ws.state.settings.notifications, quietHours: { enabled: true, from: "00:00", to: "23:59" } };
  await r.run(id);
  const quiet = await waitFor(() => ws.state.runs.find((run) => run.chatId === id && run !== paused && run.channelNotifications?.length));
  assert.equal(quiet.channelNotifications[0].reason, "quiet");
  assert.equal(fake.sent.length, 0);

  ws.state.settings.notifications.quietHours = { enabled: false, from: "22:00", to: "07:00" };
  r.update(id, { notify: false });
  await r.run(id);
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(fake.sent.length, 0, "a routine set to run quietly notifies no channel");
});

test("a send that fails is kept on the run and in the audit log, never lost silently", async (t) => {
  const { ws, r, botId } = setup(t);
  const { conn } = await connected(ws, botId, { fail: true });
  const id = r.create({ botId, name: "Inbox", prompt: "Check", cadence: DAILY, timezone: NY, notifyChannels: [{ connectionId: conn.id, conversationId: "dm-alice" }] }, T0);
  await r.run(id);
  const run = await waitFor(() => ws.state.runs.find((item) => item.chatId === id && item.channelNotifications?.length));
  assert.equal(run.channelNotifications[0].ok, false);
  assert.match(run.channelNotifications[0].reason, /offline/);
  assert.ok(ws.channels.logs(conn.id).some((entry) => entry.decision === "error" && /offline/.test(entry.reason)));
});

test("taking someone off the allowlist stops the notifications to them, and saving keeps the routine editable", async (t) => {
  const { ws, r, botId } = setup(t);
  const { conn, fake } = await connected(ws, botId);
  const id = r.create({ botId, name: "Inbox", prompt: "Check", cadence: DAILY, timezone: NY, notifyChannels: [{ connectionId: conn.id, conversationId: "dm-alice" }] }, T0);
  await ws.channels.setPolicy(conn.id, { allowlist: [] });
  await r.run(id);
  const run = await waitFor(() => ws.state.runs.find((item) => item.chatId === id && item.channelNotifications?.length));
  assert.equal(run.channelNotifications[0].reason, "not_approved");
  assert.equal(fake.sent.length, 0);
  // An edit that keeps the saved (now unapproved) destination is not refused; adding a new unapproved one is.
  r.update(id, { name: "Inbox 2", notifyChannels: [{ connectionId: conn.id, conversationId: "dm-alice" }] });
  assert.throws(() => r.update(id, { notifyChannels: [{ connectionId: conn.id, conversationId: "dm-alice" }, { connectionId: conn.id, conversationId: "dm-eve" }] }), /isn't an approved/);
  r.update(id, { notifyChannels: null });
  assert.equal("notifyChannels" in ws.chat(id).schedules[0], false);
});

test("a workflow Notification step notifies its channels; a bot can't add a destination, only keep or remove one", async (t) => {
  const { ws, botId } = setup(t);
  const { conn, fake } = await connected(ws, botId);
  const channels = [{ connectionId: conn.id, conversationId: "grp-1" }];
  const nodes = (cfg) => [
    { id: "t1", kind: "trigger", triggerKind: "manual", label: "Manual", config: {} },
    { id: "o1", kind: "output", label: "Notify", config: { destination: "notification", title: "Deploy", template: "Shipped {{release}}", ...cfg } },
  ];
  const edges = [{ id: "e1", from: "t1", to: "o1" }];
  const notifyEvents = [];
  ws.events.on("workflow.notify", (event) => notifyEvents.push(event));

  // A bot may not add channels.
  assert.throws(() => ws.workflows.create({ name: "Bot made", nodes: nodes({ channels }), edges }, { by: "bot" }), /Only the computer's owner/);
  // An imported file never brings channels with it.
  assert.throws(() => ws.workflows.create({ name: "Imported", nodes: nodes({ channels }), edges }, { by: "import" }), /Only the computer's owner/);
  // The owner may not pick an unapproved conversation either.
  assert.throws(() => ws.workflows.create({ name: "Owner bad", nodes: nodes({ channels: [{ connectionId: conn.id, conversationId: "nope" }] }), edges }), /isn't an approved/);

  const wf = ws.workflows.create({ name: "Deploys", nodes: nodes({ channels }), edges });
  assert.deepEqual(ws.workflows.get(wf.id).nodes.find((n) => n.id === "o1").config.channels, channels);
  // A bot that rewrites the step without naming channels leaves them; one that removes them may.
  ws.workflows.update(wf.id, { nodes: nodes({}) }, { by: "bot" });
  assert.deepEqual(ws.workflows.get(wf.id).nodes.find((n) => n.id === "o1").config.channels, channels);

  const run = await ws.workflows.runManual(wf.id, { inputs: { release: "v3" } });
  await waitFor(() => ws.workflows.getRun(run.id)?.status === "completed");
  assert.equal(notifyEvents.length, 1, "the desktop and phone notification still fires");
  assert.equal(fake.sent.length, 1);
  assert.equal(fake.sent[0].conversationId, "grp-1");
  assert.match(fake.sent[0].text, /Deploy[\s\S]*Shipped v3/);
  const step = ws.workflows.getRun(run.id).steps.o1;
  assert.equal(step.channelNotifications[0].ok, true);
  assert.match(step.summary, /channels: 1\/1 sent/);

  ws.workflows.update(wf.id, { nodes: nodes({ channels: [] }) }, { by: "bot" });
  assert.equal("channels" in ws.workflows.get(wf.id).nodes.find((n) => n.id === "o1").config, false);
});

test("the link refuses channel destinations from a member and hides the owner's from a member's view", () => {
  const team = {
    roles: [{ id: "r1", name: "Helper", perms: { today: ["view", "create", "manage", "use", "delete"], agents: ["view"] }, bots: "all" }],
    groups: [{ id: "g1", name: "Family", roleId: "r1" }],
    members: [{ id: "m_bob", name: "Bob", groupId: "g1", deviceIds: ["d1"] }],
  };
  const member = { kind: "member", memberId: "m_bob", deviceId: "d1" };
  const bots = [{ id: "pip", name: "Pip" }];
  const lookups = { bot: (id) => bots.find((b) => b.id === id), workflow: (id) => (id === "wf1" ? { id: "wf1", nodes: [{ id: "o1", kind: "output", config: { destination: "notification", channels: [{ connectionId: "c", conversationId: "a" }] } }] } : null) };
  assert.match(authorize(member, team, "createRoutine", [{ botId: "pip", name: "x", notifyChannels: [{ connectionId: "c", conversationId: "a" }] }], lookups) ?? "", /Only the owner/);
  assert.match(authorize(member, team, "updateRoutine", ["chat1", { notifyChannels: null }], lookups) ?? "", /Only the owner/);
  assert.match(authorize(member, team, "channelNotifyDestinations", [null], lookups) ?? "", /./);
  // A member editing a workflow may keep the owner's channels as they are, but not add one.
  assert.equal(authorize(member, team, "workflowUpdate", ["wf1", { nodes: [{ id: "o1", kind: "output", config: { destination: "notification", channels: [{ connectionId: "c", conversationId: "a" }] } }] }], lookups), "");
  assert.match(authorize(member, team, "workflowUpdate", ["wf1", { nodes: [{ id: "o1", kind: "output", config: { destination: "notification", channels: [{ connectionId: "c", conversationId: "b" }] } }] }], lookups) ?? "", /Only the owner/);

  const parts = {
    chats: [{ id: "chat1", botId: "pip", createdBy: "m_bob", time: 1, count: 0, schedules: [{ id: 1, routine: true, notifyChannels: [{ connectionId: "c", conversationId: "a" }] }] }],
    bots,
  };
  const view = filterParts(parts, member, team);
  assert.equal("notifyChannels" in view.chats[0].schedules[0], false);
});
