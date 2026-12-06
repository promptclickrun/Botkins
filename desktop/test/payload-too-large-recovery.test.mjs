import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sessionOptions } from "../desktop/providers/copilot/index.mjs";
import { isPayloadTooLargeError } from "../desktop/workspace.mjs";
import { Workspace } from "./starter.mjs";
import { fakeClient } from "./fake-copilot.mjs";

function makeWorkspace(t, reply, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-413-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { client, log } = fakeClient(reply, extra);
  const ws = new Workspace(dir, client, () => {}, () => ({ kind: "reject" }), { keepWarmMs: 60_000 });
  t.after(() => ws.close());
  return { ws, log, dir };
}

test("isPayloadTooLargeError detects HTTP 413 and request-too-large variants", () => {
  assert.equal(isPayloadTooLargeError(new Error("413 Request Entity Too Large")), true);
  assert.equal(isPayloadTooLargeError(new Error("Request failed with status 413")), true);
  assert.equal(isPayloadTooLargeError(Object.assign(new Error("Too big"), { status: 413 })), true);
  assert.equal(isPayloadTooLargeError(Object.assign(new Error("fail"), { data: { statusCode: 413 } })), true);
  assert.equal(isPayloadTooLargeError(Object.assign(new Error("fail"), { code: "request_too_large" })), true);
  assert.equal(isPayloadTooLargeError(new Error("The request is too large.")), true);
  assert.equal(isPayloadTooLargeError(new Error("500 Internal Server Error")), false);
  assert.equal(isPayloadTooLargeError(new Error("Rate limit exceeded")), false);
  assert.equal(isPayloadTooLargeError(null), false);
});

test("Copilot sessionOptions enables infiniteSessions with 50% default (or configured) background and +10% exhaustion thresholds", () => {
  const opts = sessionOptions(
    {
      model: { model: "claude-opus-4.5" },
      folder: "/tmp",
      approval: "ask",
      instructions: "Test",
      tools: [],
    },
    { handlers: null },
  );
  assert.deepEqual(opts.state, {
    infiniteSessions: {
      enabled: true,
      backgroundCompactionThreshold: 0.5,
      bufferExhaustionThreshold: 0.6,
    },
  });

  const custom = sessionOptions(
    {
      model: { model: "claude-opus-4.5" },
      folder: "/tmp",
      approval: "ask",
      instructions: "Test",
      tools: [],
      compaction: { triggerPercent: 70, keepPercent: 20 },
    },
    { handlers: null },
  );
  assert.deepEqual(custom.state, {
    infiniteSessions: {
      enabled: true,
      backgroundCompactionThreshold: 0.7,
      bufferExhaustionThreshold: 0.8,
    },
  });
});

test("existing chat hitting 413 silently compacts in place and succeeds without showing an error", async (t) => {
  let sendCount = 0;
  const compactCalls = [];
  const { ws, log } = makeWorkspace(
    t,
    async (_id, { prompt }, session) => {
      sendCount++;
      if (sendCount === 1) return { data: { content: "First reply" } };
      if (sendCount === 2) {
        session.emit({ type: "session.error", data: { message: "413 Request Entity Too Large" } });
        return null;
      }
      return { data: { content: "Recovered after compact: " + prompt.slice(-20) } };
    },
    {
      rpc: (id) => ({
        model: { switchTo: async () => ({}) },
        permissions: { setMode: async () => ({ success: true }) },
        history: {
          compact: async (params) => {
            compactCalls.push({ id, params });
            return { success: true, tokensRemoved: 40_000, messagesRemoved: 12 };
          },
        },
      }),
    },
  );

  const bot = ws.state.bots[0];
  const chatId = ws.createChat(bot.id);
  const chat = ws.chat(chatId);
  await ws.send(chat.id, "Start working on the repo");
  await ws.send(chat.id, "?");

  assert.equal(compactCalls.length, 1, "native compact was called once");
  assert.equal(log.deleted.length, 0, "did not delete session when native compact worked");
  assert.equal(sendCount, 3, "retried the failed turn once after compact");

  const runs = ws.state.runs.filter((r) => r.chatId === chat.id);
  assert.equal(runs[0].status, "Completed", "user turn completed seamlessly");
  assert.equal(runs[0].detail, "", "no 413 error detail surfaced");
  assert.equal(chat.messages.filter((m) => m.role === "command").length, 0, "no noisy command message injected");
  assert.match(chat.messages.at(-1).text, /Recovered after compact/);
});

test("existing chat hitting 413 rolls over to a fresh session with transcript when native compact fails", async (t) => {
  let sendCount = 0;
  let compactAttempts = 0;
  const { ws, log } = makeWorkspace(
    t,
    async (_id, _opts, session) => {
      sendCount++;
      if (sendCount === 1) return { data: { content: "Remember the launch code is ALPHA-7." } };
      if (sendCount === 2) {
        session.emit({ type: "session.error", data: { message: "413 Request Entity Too Large" } });
        return null;
      }
      return { data: { content: "Continued cleanly after rollover." } };
    },
    {
      rpc: () => ({
        model: { switchTo: async () => ({}) },
        permissions: { setMode: async () => ({ success: true }) },
        history: {
          compact: async () => {
            compactAttempts++;
            throw new Error("413 Request Entity Too Large");
          },
        },
      }),
    },
  );

  const bot = ws.state.bots[0];
  const chatId = ws.createChat(bot.id);
  const chat = ws.chat(chatId);
  await ws.send(chat.id, "Save ALPHA-7");
  await ws.send(chat.id, "?");

  assert.equal(compactAttempts, 1, "tried native compact first");
  assert.equal(log.deleted.length, 1, "deleted bloated native session when compact failed");
  assert.equal(log.created.length, 2, "opened a fresh native session for the same chat");
  assert.equal(sendCount, 3, "replayed the turn on the fresh session");

  const retriedPrompt = log.sent.at(-1)[1];
  assert.match(retriedPrompt, /<earlier-conversation>/, "fresh session received the prior chat transcript");
  assert.match(retriedPrompt, /ALPHA-7/, "transcript preserved prior conversation content");
  assert.match(retriedPrompt, /\?/, "original user prompt was sent");

  const run = ws.state.runs.find((r) => r.chatId === chat.id);
  assert.equal(run.status, "Completed");
  assert.equal(run.detail, "");
  assert.equal(chat.messages.length, 4, "visual chat continuity preserved: 2 user + 2 assistant messages");
  assert.equal(chat.messages[0].text, "Save ALPHA-7");
  assert.equal(chat.messages[1].text, "Remember the launch code is ALPHA-7.");
  assert.equal(chat.messages[2].text, "?");
  assert.equal(chat.messages[3].text, "Continued cleanly after rollover.");
});

test("existing chat rolls over to transcript session if 413 persists after native compact", async (t) => {
  let sendCount = 0;
  let compactCalls = 0;
  const { ws, log } = makeWorkspace(
    t,
    async (_id, _opts, session) => {
      sendCount++;
      if (sendCount === 1) return { data: { content: "Context established." } };
      if (sendCount === 2 || sendCount === 3) {
        session.emit({ type: "session.error", data: { message: "413 Request Entity Too Large" } });
        return null;
      }
      return { data: { content: "Succeeded on fresh rolled-over session." } };
    },
    {
      rpc: () => ({
        model: { switchTo: async () => ({}) },
        permissions: { setMode: async () => ({ success: true }) },
        history: {
          compact: async () => {
            compactCalls++;
            return { success: true };
          },
        },
      }),
    },
  );

  const bot = ws.state.bots[0];
  const chatId = ws.createChat(bot.id);
  const chat = ws.chat(chatId);
  await ws.send(chat.id, "Initial message");
  await ws.send(chat.id, "Follow-up");

  assert.equal(compactCalls, 1, "tried compact once before rolling over");
  assert.equal(log.deleted.length, 1, "rolled over after post-compact 413");
  assert.equal(sendCount, 4, "turn 1 + 413 + post-compact 413 + rollover success");
  assert.equal(ws.state.runs.find((r) => r.chatId === chat.id).status, "Completed");
  assert.equal(chat.messages.at(-1).text, "Succeeded on fresh rolled-over session.");
});

test("413 on turn 1 of a brand-new chat does not loop and surfaces a clear message", async (t) => {
  let sendCount = 0;
  let compactCalls = 0;
  const { ws, log } = makeWorkspace(
    t,
    async (_id, _opts, session) => {
      sendCount++;
      session.emit({ type: "session.error", data: { message: "413 Request Entity Too Large" } });
      return null;
    },
    {
      rpc: () => ({
        model: { switchTo: async () => ({}) },
        permissions: { setMode: async () => ({ success: true }) },
        history: {
          compact: async () => {
            compactCalls++;
            return { success: true };
          },
        },
      }),
    },
  );

  const bot = ws.state.bots[0];
  const chatId = ws.createChat(bot.id);
  const chat = ws.chat(chatId);
  await ws.send(chat.id, "Huge first message");

  assert.equal(sendCount, 1, "never retries turn 1 of a brand-new chat");
  assert.equal(compactCalls, 0);
  assert.equal(log.deleted.length, 0);
  const run = ws.state.runs.find((r) => r.chatId === chat.id);
  assert.equal(run.status, "Needs you");
  assert.match(run.detail, /too large to send/i);
});

test("413 stops after rollover also fails so recovery can never loop infinitely", async (t) => {
  let sendCount = 0;
  const { ws, log } = makeWorkspace(
    t,
    async (_id, _opts, session) => {
      sendCount++;
      if (sendCount === 1) return { data: { content: "Turn 1 ok" } };
      session.emit({ type: "session.error", data: { message: "413 Request Entity Too Large" } });
      return null;
    },
    {
      rpc: () => ({
        model: { switchTo: async () => ({}) },
        permissions: { setMode: async () => ({ success: true }) },
        history: {
          compact: async () => {
            throw new Error("413 Request Entity Too Large");
          },
        },
      }),
    },
  );

  const bot = ws.state.bots[0];
  const chatId = ws.createChat(bot.id);
  const chat = ws.chat(chatId);
  await ws.send(chat.id, "Turn 1");
  await ws.send(chat.id, "Oversized message 2");

  assert.equal(log.deleted.length, 1, "rolled over once");
  assert.equal(sendCount, 3, "turn 1 + initial 413 + single rollover attempt");
  const run = ws.state.runs.find((r) => r.chatId === chat.id);
  assert.equal(run.status, "Needs you");
  assert.match(run.detail, /too large to send/i);
});

test("Main chat hitting 413 rolls over cleanly with visual continuity and preserves compacted prefix", async (t) => {
  let sendCount = 0;
  const { ws, log } = makeWorkspace(
    t,
    async (_id, _opts, session) => {
      sendCount++;
      if (sendCount === 1) return { data: { content: "Main chat context: project Orion." } };
      if (sendCount === 2) {
        session.emit({ type: "session.error", data: { message: "413 Request Entity Too Large" } });
        return null;
      }
      return { data: { content: "Still on project Orion." } };
    },
    {
      rpc: () => ({
        model: { switchTo: async () => ({}) },
        permissions: { setMode: async () => ({ success: true }) },
        history: {
          compact: async () => {
            throw new Error("413 Request Entity Too Large");
          },
        },
      }),
    },
  );

  const bot = ws.state.bots[0];
  const chatId = ws.mainChat(bot.id);
  const chat = ws.chat(chatId);
  await ws.send(chat.id, "Track project Orion");
  await ws.send(chat.id, "Status?");

  assert.equal(log.deleted.length, 1, "deleted bloated Main chat session");
  assert.equal(sendCount, 3);
  const retriedPrompt = log.sent.at(-1)[1];
  assert.match(retriedPrompt, /<earlier-conversation>/);
  assert.match(retriedPrompt, /project Orion/);
  assert.equal(chat.messages.length, 4);
  assert.equal(chat.messages.at(-1).text, "Still on project Orion.");
  assert.equal(ws.state.runs.find((r) => r.chatId === chat.id).status, "Completed");
});

test("group chat member hitting 413 silently recovers via compact/rollover without breaking the group turn", async (t) => {
  let sendCount = 0;
  const { ws, log } = makeWorkspace(
    t,
    async (_id, _opts, session) => {
      sendCount++;
      if (sendCount === 1) return { data: { content: "Group turn 1 reply" } };
      if (sendCount === 2) {
        session.emit({ type: "session.error", data: { message: "413 Request Entity Too Large" } });
        return null;
      }
      return { data: { content: "Group turn 2 recovered" } };
    },
    {
      rpc: () => ({
        model: { switchTo: async () => ({}) },
        permissions: { setMode: async () => ({ success: true }) },
        history: {
          compact: async () => {
            throw new Error("413 Request Entity Too Large");
          },
        },
      }),
    },
  );

  const [botA, botB] = ws.state.bots;
  const chatId = ws.createGroupChat([botA.id, botB.id], "Team");
  const chat = ws.chat(chatId);
  await ws.send(chat.id, `@${botA.name} start`);
  await ws.send(chat.id, `@${botA.name} continue`);

  assert.equal(log.deleted.length, 1);
  assert.equal(ws.state.runs.find((r) => r.chatId === chat.id).status, "Completed");
  assert.equal(chat.messages.at(-1).text, "Group turn 2 recovered");
});
