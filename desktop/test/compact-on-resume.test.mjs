// Compact-on-resume & Default compaction model (desktop/workspace.mjs, desktop/canvas.mjs, desktop/preferences.mjs).
import test from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import { compactionTranscript } from "../desktop/canvas.mjs";
import {
  COMPACT_ON_RESUME_DEFAULT,
  COMPACT_ON_RESUME_MAX,
  COMPACT_ON_RESUME_MIN,
  changeSettings,
  compactOnResumeField,
  defaultSettings,
} from "../desktop/preferences.mjs";
import { COMPACT_ON_RESUME_CHAR_MIN, COMPACT_ON_RESUME_TOKEN_MIN } from "../desktop/workspace.mjs";
import { fakeClient, tempDir } from "./fake-copilot.mjs";

function setup(t, reply, options = {}) {
  const dir = tempDir(t);
  const fake = fakeClient(reply, {
    models: [{ id: "auto" }, { id: "small-mini", supportedReasoningEfforts: ["low", "medium"] }, { id: "big-model" }],
    ...options.extra,
  });
  const ws = new Workspace(join(dir, "data"), fake.client, () => {});
  return { dir, ws, ...fake };
}

function seedConversation(chat, count = 6, body = "Discussion turn.") {
  const now = Date.now() - 2 * 60 * 60_000;
  for (let i = 0; i < count; i++) {
    const runId = "r-" + i;
    chat.messages.push({ role: "user", text: `Question ${i}: ${body}`, runId, time: now + i * 2000 });
    chat.messages.push({ role: "assistant", text: `Answer ${i}: ${body}`, runId, time: now + i * 2000 + 1000 });
  }
  chat.time = Date.now() - 90 * 60_000; // 90 minutes idle
}

test("compactOnResumeMinutes validation and compactionModel scope", async (t) => {
  assert.equal(defaultSettings.compactOnResumeMinutes, COMPACT_ON_RESUME_DEFAULT);
  assert.equal(compactOnResumeField(0), 0);
  assert.equal(compactOnResumeField(COMPACT_ON_RESUME_MIN), COMPACT_ON_RESUME_MIN);
  assert.equal(compactOnResumeField(COMPACT_ON_RESUME_MAX), COMPACT_ON_RESUME_MAX);
  assert.throws(() => compactOnResumeField(4), /Choose off, or 5 to 1440/);
  assert.throws(() => compactOnResumeField(1441), /Choose off, or 5 to 1440/);
  assert.throws(() => compactOnResumeField("60"), /Choose off, or 5 to 1440/);

  const updated = changeSettings(defaultSettings, { compactOnResumeMinutes: 120 });
  assert.equal(updated.compactOnResumeMinutes, 120);
  const disabled = changeSettings(updated, { compactOnResumeMinutes: 0 });
  assert.equal(disabled.compactOnResumeMinutes, 0);

  const { ws } = setup(t, async () => ({ data: { content: "ok" } }));
  const models = await ws.models();
  const mini = models.find((m) => m.id === "small-mini");
  assert.ok(mini?.available);
  await ws.setModel("compaction", null, { model: "small-mini", provider: mini.provider, reasoningEffort: "low" });
  assert.deepEqual(ws.state.settings.compactionModel, {
    model: "small-mini",
    provider: mini.provider,
    ...(mini.source && { source: mini.source }),
    reasoningEffort: "low",
  });
  await assert.rejects(() => ws.setModel("compaction", null, { model: "small-mini", provider: mini.provider }, "fast"), /Unknown fast mode or scope/);
  await ws.setModel("compaction", null, null);
  assert.equal(ws.state.settings.compactionModel, undefined);
});

test("compact on resume uses compactionModel before the turn, rolls over the session, and delivers the new message", async (t) => {
  const { ws, log } = setup(t, async (id, options) => {
    if (id.startsWith("compact-resume-")) {
      return { data: { content: "Compacted summary: auth refactor decided, src/auth.ts edited." } };
    }
    return { data: { content: "Resumed reply with: " + (options.prompt.includes("Compacted summary:") ? "summary" : "raw") } };
  });
  const models = await ws.models();
  const mini = models.find((m) => m.id === "small-mini");
  await ws.setModel("compaction", null, { model: "small-mini", provider: mini.provider, reasoningEffort: "low" });

  const chatId = ws.createChat("pip");
  const chat = ws.chat(chatId);
  chat.established = true;
  chat.sessions = { copilot: { through: 0 } };
  seedConversation(chat, 4);
  chat.context = { current: COMPACT_ON_RESUME_TOKEN_MIN + 5000, limit: 200_000, updatedAt: chat.time };
  const priorLength = chat.messages.length;

  await ws.send(chatId, "Pick up where we left off");

  // Compaction ran in its own disposable session using small-mini.
  const compactId = [...log.configs.keys()].find((k) => k.startsWith("compact-resume-"));
  assert.ok(compactId, "disposable compact-resume session should have been created");
  assert.equal(log.configs.get(compactId).model, "small-mini");
  assert.equal(log.configs.get(compactId).inference?.reasoningEffort, "low");
  assert.equal(log.sessions.get(compactId).toolNames().length, 0, "compaction session must be tool-free");

  // Chat recorded the compaction boundary right before the incoming user message.
  assert.equal(chat.compacted?.through, priorLength);
  assert.match(chat.compacted?.text ?? "", /Compacted summary: auth refactor decided/);
  // The main turn received <earlier-conversation> containing the summary and answered cleanly.
  const mainSent = log.sent.filter(([id]) => id === chatId).at(-1);
  assert.match(mainSent[1], /<earlier-conversation>[\s\S]*Compacted summary: auth refactor decided[\s\S]*<\/earlier-conversation>/);
  assert.match(mainSent[1], /Pick up where we left off/);
  assert.equal(chat.messages.at(-1).text, "Resumed reply with: summary");
});

test("compact on resume skips when disabled, not idle long enough, below size threshold, or on excluded chat types", async (t) => {
  const { ws, log } = setup(t, async (id) => {
    if (id.startsWith("compact-resume-")) return { data: { content: "should not run" } };
    return { data: { content: "plain reply" } };
  });

  // 1) Disabled (0 minutes).
  ws.state.settings.compactOnResumeMinutes = 0;
  const c1 = ws.createChat("pip");
  seedConversation(ws.chat(c1), 4);
  ws.chat(c1).context = { current: 90_000, limit: 128_000 };
  await ws.send(c1, "Still disabled");
  assert.equal([...log.configs.keys()].some((k) => k.startsWith("compact-resume-")), false);

  // 2) Enabled, but idle only 20 minutes (< 60m default).
  ws.state.settings.compactOnResumeMinutes = 60;
  const c2 = ws.createChat("pip");
  seedConversation(ws.chat(c2), 4);
  ws.chat(c2).time = Date.now() - 20 * 60_000;
  ws.chat(c2).context = { current: 90_000, limit: 128_000 };
  await ws.send(c2, "Back quickly");
  assert.equal([...log.configs.keys()].some((k) => k.startsWith("compact-resume-")), false);

  // 3) Idle 90m, but small context (below 50k tokens and below 40% ratio).
  const c3 = ws.createChat("pip");
  seedConversation(ws.chat(c3), 4);
  ws.chat(c3).context = { current: 15_000, limit: 200_000 };
  await ws.send(c3, "Small chat");
  assert.equal([...log.configs.keys()].some((k) => k.startsWith("compact-resume-")), false);

  // 4) Idle 90m, large context, but task board chat -> skipped.
  const c4 = ws.createChat("pip");
  seedConversation(ws.chat(c4), 4);
  ws.chat(c4).taskId = "task-1";
  ws.chat(c4).context = { current: 90_000, limit: 128_000 };
  await ws.send(c4, "Task turn");
  assert.equal([...log.configs.keys()].some((k) => k.startsWith("compact-resume-")), false);

  // 5) Ratio threshold (>= 40% of 100k limit = 42k tokens) triggers even below 50k tokens.
  const c5 = ws.createChat("pip");
  seedConversation(ws.chat(c5), 4);
  ws.chat(c5).context = { current: 42_000, limit: 100_000 };
  await ws.send(c5, "Ratio trigger");
  assert.equal([...log.configs.keys()].filter((k) => k.startsWith("compact-resume-")).length, 1);

  // 6) Fallback char threshold triggers when chat.context is missing and uncompacted messages >= 120k chars.
  const c6 = ws.createChat("pip");
  const bigChunk = "A".repeat(Math.ceil(COMPACT_ON_RESUME_CHAR_MIN / 8));
  seedConversation(ws.chat(c6), 5, bigChunk); // 10 messages >= 8 and > 120k chars
  delete ws.chat(c6).context;
  await ws.send(c6, "Char fallback trigger");
  assert.equal([...log.configs.keys()].filter((k) => k.startsWith("compact-resume-")).length, 2);
});

test("compact on resume fails open on timeout or model error without failing the user turn", async (t) => {
  // Timeout case
  {
    const { ws } = setup(t, async (id) => {
      if (id.startsWith("compact-resume-")) {
        await new Promise((resolve) => setTimeout(resolve, 250));
        return { data: { content: "too late" } };
      }
      return { data: { content: "turn succeeded despite timeout" } };
    });
    ws.compactOnResumeTimeoutMs = 40;
    const chatId = ws.createChat("pip");
    const chat = ws.chat(chatId);
    seedConversation(chat, 4);
    chat.context = { current: 80_000, limit: 128_000 };
    await ws.send(chatId, "Please answer");
    assert.equal(chat.compacted, undefined, "timed-out compaction must not mutate chat.compacted");
    assert.equal(chat.messages.at(-1).text, "turn succeeded despite timeout");
  }

  // Error case
  {
    const { ws } = setup(t, async (id) => {
      if (id.startsWith("compact-resume-")) throw new Error("provider 503");
      return { data: { content: "turn succeeded despite error" } };
    });
    const chatId = ws.createChat("pip");
    const chat = ws.chat(chatId);
    seedConversation(chat, 4);
    chat.context = { current: 80_000, limit: 128_000 };
    await ws.send(chatId, "Still answer");
    assert.equal(chat.compacted, undefined);
    assert.equal(chat.messages.at(-1).text, "turn succeeded despite error");
  }
});

test("compactionTranscript chains off prior chat.compacted, lifts the 30k cap, and includes run file/command metadata", () => {
  const longText = "x".repeat(45_000);
  const chat = {
    compacted: { text: "Earlier decisions: use SQLite.", through: 2 },
    messages: [
      { role: "user", text: "Old message 0 (already compacted)", runId: "r0" },
      { role: "assistant", text: "Old answer 0 (already compacted)", runId: "r0" },
      { role: "user", text: "Recent refactor prompt: " + longText, runId: "r1" },
      { role: "assistant", text: "Done refactoring auth.", runId: "r1" },
    ],
  };
  const runs = [
    {
      id: "r1",
      steps: [
        { name: "read", label: "desktop/src/auth.ts", input: '{"path":"desktop/src/auth.ts"}', status: "Done" },
        { name: "edit", label: "desktop/src/auth.ts", input: '{"path":"desktop/src/auth.ts"}', status: "Done" },
        { name: "bash", label: "npm test", status: "Done" },
      ],
    },
  ];
  const out = compactionTranscript(chat, "Alfie", { runs });
  assert.match(out, /^Previous summary:\nEarlier decisions: use SQLite\./);
  assert.doesNotMatch(out, /already compacted/);
  assert.ok(out.length > 45_000, "must preserve more than the old 30k forkTranscript cap");
  assert.match(out, /\[work: files: read: desktop\/src\/auth\.ts, edit: desktop\/src\/auth\.ts \| commands: npm test\]/);
});
