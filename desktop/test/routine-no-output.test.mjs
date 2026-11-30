import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import { decide } from "../desktop/notify.mjs";

const T0 = Date.UTC(2026, 10, 17, 12);
const DAILY = { kind: "daily", time: "09:00" };

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-routine-no-output-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const script = { reply: "This work is complete.", handlers: new Set() };
  const session = {
    on: (handler) => (script.handlers.add(handler), () => script.handlers.delete(handler)),
    disconnect: async () => {},
    abort: async () => {},
    send: async ({ prompt }) => {
      const id = "message:" + prompt;
      for (const handler of script.handlers) handler({ type: "user.message", id, data: { messageId: id } });
      if (script.reply) for (const handler of script.handlers) handler({ type: "assistant.message", data: { originatingMessageId: id, content: script.reply } });
      for (const handler of script.handlers) handler({ type: "session.idle", data: { mode: "interactive" } });
      return id;
    },
  };
  const client = async () => ({ createSession: async () => session, resumeSession: async () => session, deleteSession: async () => {} });
  return { ws: new Workspace(dir, client, () => {}, () => ({ kind: "reject" })), script, session };
}

test("a routine that replies [SILENT] completes with no message, delivery or notification", async (t) => {
  const { ws, script, session } = setup(t);
  const target = ws.createChat("pip");
  script.reply = "  [SILENT]\n";
  const routine = ws.panels.routines.create({ botId: "pip", name: "Watcher", prompt: "Check for news.", cadence: DAILY, deliver: { to: "chat", chatId: target } }, T0);
  await ws.panels.routines.run(routine);
  const run = ws.state.runs[0];
  assert.equal(run.status, "Completed");
  assert.equal(run.silent, true);
  assert.equal(ws.chat(routine).messages.filter((m) => m.role === "assistant").length, 0);
  assert.equal(ws.chat(target).messages.length, 0);
  assert.equal(decide({ type: "turn", bot: ws.bot("pip"), chat: ws.chat(routine), run }, { settings: ws.state.settings, focused: false }), null);

  script.reply = "[SILENT] but here is news";
  await ws.panels.routines.run(routine);
  assert.equal(ws.state.runs[0].silent, undefined, "only the bare word is silent");
  assert.equal(ws.chat(target).messages.length, 1);

  // Even if a routine emitted interim status text before a tool call, ending with [SILENT] keeps it quiet.
  const beforeTarget = ws.chat(target).messages.length;
  const emit = (event) => { for (const handler of script.handlers) handler(event); };
  const origSend = session.send;
  session.send = async ({ prompt }) => {
    const id = "message:" + prompt;
    emit({ type: "user.message", id, data: { messageId: id } });
    emit({ type: "assistant.message", data: { messageId: id + ":1", content: "Checking inbox..." } });
    emit({ type: "tool.execution_start", data: { toolCallId: "t1", toolName: "bash" } });
    emit({ type: "tool.execution_complete", data: { toolCallId: "t1", success: true } });
    emit({ type: "assistant.message", data: { messageId: id + ":2", content: "[SILENT]" } });
    emit({ type: "session.idle", data: { mode: "interactive" } });
    return id;
  };
  try {
    await ws.panels.routines.run(routine);
  } finally {
    session.send = origSend;
  }
  assert.equal(ws.state.runs[0].silent, true, "routine ending in [SILENT] stays silent after interim status");
  assert.equal(ws.state.runs[0].noOutput, true);
  assert.equal(ws.chat(target).messages.length, beforeTarget, "no delivery to target chat");
  assert.equal(decide({ type: "turn", bot: ws.bot("pip"), chat: ws.chat(routine), run: ws.state.runs[0] }, { settings: ws.state.settings, focused: false }), null);
});

test("a no-output routine completes on idle without publishing or notifying its reply", async (t) => {
  const { ws, script } = setup(t);
  const routine = ws.panels.routines.create({
    botId: "pip",
    name: "Background check",
    prompt: "Check the inbox and do the work.",
    cadence: DAILY,
    deliver: { to: "none" },
  }, T0);
  const spare = ws.createChat("pip");

  await ws.panels.routines.run(routine);
  const run = ws.state.runs[0];
  assert.equal(run.status, "Completed");
  assert.equal(run.noOutput, true, "the run history records that no output was published");
  assert.equal(ws.chat(routine).messages.filter((message) => message.role === "assistant").length, 0);
  assert.equal(ws.chat(spare).messages.length, 0);
  assert.equal(ws.board.items.length, 0);
  assert.equal(decide({ type: "turn", bot: ws.bot("pip"), chat: ws.chat(routine), run }, { settings: ws.state.settings, focused: false }), null);

  script.reply = "";
  const idleOnly = ws.panels.routines.create({ botId: "pip", name: "Idle check", prompt: "Do the check.", cadence: DAILY, deliver: { to: "none" } }, T0);
  await ws.panels.routines.run(idleOnly);
  assert.equal(ws.state.runs[0].status, "Completed", "provider idle with no text is still success");
  assert.equal(ws.chat(idleOnly).messages.filter((message) => message.role === "assistant").length, 0);

  const ordinary = ws.createChat("pip");
  await ws.send(ordinary, "Say something.");
  await ws.active.get(ordinary)?.done;
  assert.equal(ws.state.runs[0].status, "Needs you", "empty interactive turns retain reply validation");
});

test("a routine delivered to chat carries unique MEDIA lines and A2UI surfaces from interim messages", async (t) => {
  const { ws, script, session } = setup(t);
  const target = ws.createChat("pip");
  const routine = ws.panels.routines.create({
    botId: "pip",
    name: "Chart brief",
    prompt: "Send today's chart.",
    cadence: DAILY,
    deliver: { to: "chat", chatId: target },
  }, T0);
  const emit = (event) => { for (const handler of script.handlers) handler(event); };
  const origSend = session.send;
  session.send = async ({ prompt }) => {
    const id = "message:" + prompt;
    emit({ type: "user.message", id, data: { messageId: id } });
    emit({ type: "assistant.message", data: { messageId: id + ":1", content: "Built the chart.\nMEDIA: /tmp/brief-chart.png" } });
    emit({ type: "tool.execution_start", data: { toolCallId: "t1", toolName: "bash" } });
    emit({ type: "tool.execution_complete", data: { toolCallId: "t1", success: true } });
    emit({ type: "assistant.message", data: { messageId: id + ":2", content: "Here is your morning summary." } });
    emit({ type: "session.idle", data: { mode: "interactive" } });
    return id;
  };
  try {
    await ws.panels.routines.run(routine);
  } finally {
    session.send = origSend;
  }
  const delivered = ws.chat(target).messages.at(-1);
  assert.ok(delivered, "routine delivered a message to the target chat");
  assert.match(delivered.text, /MEDIA: \/tmp\/brief-chart\.png/);
  assert.match(delivered.text, /Here is your morning summary\./);
});

