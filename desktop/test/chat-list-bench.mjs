// What a phone is sent while one bot works for 60 s, through the real Workspace and LinkHost.
// The turn is scripted from the median of real 45-90 s turns on a busy host: 8 tool steps, a model
// call every 6 s (each one reports usage and the context window), interim text before some tools,
// and reply text the rest of the time. The phone acknowledges every answer, polled each 250 ms
// (the relay's pace). Not part of `npm test`:
//   node test/chat-list-bench.mjs [--chats N] [--mode legacy|delta|both] [--json]
import { LinkHost } from "../desktop/link/index.mjs";
import { fakeClient, tempDir, tick } from "./fake-copilot.mjs";
import { Workspace } from "./starter.mjs";

const args = process.argv.slice(2);
const flag = (name, fallback) => {
  const at = args.indexOf("--" + name);
  return at >= 0 ? args[at + 1] : fallback;
};
const CHATS = Number(flag("chats", 100));
const MODE = flag("mode", "both");
const TICK_MS = 250;
const SECONDS = 60;

/** A chat row as busy hosts hold them: a title, a model, a context window, a last message. */
function seedChat(i, now) {
  const text = "Here is what I found about item " + i + ". ".repeat(1) + "The summary goes on for a while so the preview is cut at the usual length. ".repeat(3);
  return {
    id: "seed-" + String(i).padStart(4, "0"),
    botId: ["pip", "scout", "patch"][i % 3],
    title: "Seeded chat number " + i + " about a topic",
    time: now - (i + 1) * 60_000,
    model: { provider: "copilot", model: "claude-sonnet-4.5" },
    ...(i % 7 === 0 && { pinned: true }),
    ...(i % 9 === 0 && { archived: true }),
    context: { current: 40_000 + i * 13, limit: 200_000, system: 9000, tools: 12000, conversation: 19000 + i, messages: 12, updatedAt: now - i * 1000 },
    messages: [
      { role: "user", text: "Question " + i, time: now - (i + 2) * 60_000 },
      { role: "assistant", text, time: now - (i + 1) * 60_000, botId: "pip" },
    ],
  };
}

/** The 60 s turn: what happens at each second. */
function script() {
  const events = new Map();
  const at = (second, fn) => events.set(second, [...(events.get(second) ?? []), fn]);
  for (let call = 0; call < 10; call++) {
    const second = 2 + call * 6;
    at(second, (emit, ctx) => {
      emit({ type: "assistant.usage", data: { model: "m1", inputTokens: 2000, outputTokens: 120, cacheReadTokens: 30_000 } });
      emit({ type: "session.usage_info", data: { currentTokens: (ctx.tokens += 1800), tokenLimit: 200_000, systemTokens: 9000, toolDefinitionsTokens: 12000, conversationTokens: ctx.tokens - 21000, messagesLength: 4 + call * 2 } });
    });
  }
  for (let step = 0; step < 8; step++) {
    const second = 4 + step * 7;
    if (step % 2 === 0) at(second - 1, (emit) => emit({ type: "assistant.message_delta", data: { messageId: "i" + step, deltaContent: "Let me look at part " + step + " first. " } }));
    at(second, (emit) => emit({ type: "tool.execution_start", data: { toolCallId: "t" + step, toolName: "bash", arguments: { command: "ls -la /src/part" + step } } }));
    at(second + 2, (emit) => emit({ type: "tool.execution_complete", data: { toolCallId: "t" + step, success: true, result: { content: "file-" + step + "\n".repeat(3) } } }));
  }
  for (let second = 1; second < SECONDS; second++) {
    if (events.has(second)) continue;
    at(second, (emit) => emit({ type: "assistant.message_delta", data: { messageId: "r", deltaContent: "words " + second + " " } }));
  }
  return events;
}

async function measure(mode) {
  const cleanups = [];
  const t = { after: (fn) => cleanups.push(fn) };
  const dir = tempDir(t);
  let session;
  let finish;
  const fake = fakeClient(undefined, { send: (id, options, s) => ((session = s), new Promise((resolve) => (finish = resolve))) });
  const listeners = new Set();
  const ws = new Workspace(dir, fake.client, () => listeners.forEach((fn) => fn()), { oauthPort: 0, openExternal: async () => {} });
  const now = Date.now();
  ws.state.chats.push(...Array.from({ length: CHATS }, (_, i) => seedChat(i, now)));
  const chatId = ws.createChat("pip", "The working chat");
  const host = new LinkHost({
    dir: tempDir(t),
    relay: false,
    backend: { info: () => ({ app: "botkins", version: "0", platform: "linux" }), snapshot: () => ws.snapshot(), call: () => null, subscribe: (fn) => (listeners.add(fn), () => listeners.delete(fn)) },
  });
  const device = host.store.addDevice({ name: "Bench", platform: "ios", publicKey: Buffer.alloc(32) });
  const phone = { deviceId: device.id };
  const never = new Promise(() => {});
  const delta = mode === "delta";
  let have = {};
  const totals = { answers: 0, chatsSent: 0, chatsBytes: 0, contextSent: 0, contextBytes: 0, allBytes: 0 };
  const byPart = {};
  const sync = (record) => {
    const raw = host.sync(phone, {
      epoch: host.epoch, have, watch: [chatId], steps: "light", appends: {}, reasoningWatch: [chatId], runSteps: "delta", runSummaries: "delta", templateVersion: 2,
      ...(delta && { chatSummaries: "delta" }),
    }, never);
    if (!raw?.text) return;
    const news = JSON.parse(raw.text);
    have = news.v;
    if (!record) return;
    totals.answers++;
    totals.allBytes += Buffer.byteLength(raw.text);
    if ("chats" in news.parts) {
      totals.chatsSent++;
      totals.chatsBytes += Buffer.byteLength(JSON.stringify(news.parts.chats));
    }
    for (const [name, value] of Object.entries(news.parts)) {
      const key = name.replace(/:.*/, ":*");
      const entry = (byPart[key] ??= { sent: 0, bytes: 0 });
      entry.sent++;
      entry.bytes += Buffer.byteLength(JSON.stringify(value));
      if (!name.startsWith("context:")) continue;
      totals.contextSent++;
      totals.contextBytes += Buffer.byteLength(JSON.stringify(value));
    }
  };
  ws.send(chatId, "Do the thing").catch(() => {});
  for (let i = 0; !session && i < 500; i++) await tick(2);
  if (!session) throw new Error("the turn never started");
  sync(false);
  const first = Buffer.byteLength(JSON.stringify(JSON.parse(host.parts.get("chats").json)));
  const events = script();
  const ctx = { tokens: 30_000 };
  const emit = (event) => session.emit(event);
  for (let at = 0; at < (SECONDS * 1000) / TICK_MS; at++) {
    const ms = at * TICK_MS;
    if (ms % 1000 === 0) for (const fn of events.get(ms / 1000) ?? []) fn(emit, ctx);
    await tick();
    sync(true);
  }
  finish({ data: { content: "All done." } });
  for (let i = 0; i < 20; i++) await tick(2);
  sync(true);
  await host.stop();
  ws.close?.();
  for (const fn of cleanups) fn();
  if (args.includes("--parts")) console.table(byPart);
  return { mode, chats: CHATS + 1, fullListBytes: first, ...totals };
}

const modes = MODE === "both" ? ["legacy", "delta"] : [MODE];
const results = [];
for (const mode of modes) results.push(await measure(mode));
if (args.includes("--json")) console.log(JSON.stringify(results));
else console.table(results);
