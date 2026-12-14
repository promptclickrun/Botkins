import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { Workspace, starterBots } from "./starter.mjs";
import { ModelProvider, ProviderSession, Providers } from "../desktop/providers/index.mjs";
import { resolvePrompt, buildInventory } from "../desktop/providers/commands.mjs";
import { baseParts, chatPart } from "../desktop/link/parts.mjs";
import { canvasPage } from "../src/shared/chatCanvas.ts";

function folder(t) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-main-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test("clear point survives restart and syncs without trimming watched history or unfinished work", async t => {
  const dir = folder(t);
  const open = () => new Workspace(dir, async () => ({}), () => {});
  const ws = open();
  const id = ws.mainChat("pip");
  const chat = ws.chat(id);
  const summary = host => baseParts(host.snapshot(), {}).chats.find(c => c.id === id);
  chat.messages.push({ role: "user", text: "old" }, { role: "user", runId: "live", text: "new" });
  ws.state.runs.unshift({ id: "live", chatId: id, status: "Working", time: Date.now(), steps: [] });
  await assert.rejects(ws.changeMainFork(id, "clear", undefined, undefined, "other"), /Only the person/);
  await assert.rejects(ws.changeMainFork(ws.createChat("pip"), "clear"), /Main chat/);
  await ws.changeMainFork(id, "clear");
  const mark = summary(ws).canvasClear;
  assert.equal(mark.before, 1);
  assert.ok(mark.at > 0);
  const page = chatPart(ws.snapshot(), id);
  assert.equal(page.messages.length, 2);
  assert.deepEqual(canvasPage(page.messages, page.from, mark.before).messages.map(m => m.text), ["new"]);
  assert.equal(canvasPage(page.messages, 20, mark.before).from, 20);
  const restarted = open();
  assert.deepEqual(summary(restarted).canvasClear, mark);
  await restarted.changeMainFork(id, "show");
  assert.equal(summary(restarted).canvasClear, null);
  assert.equal(restarted.chat(id).messages[0].text, "old");
});

test("a pending approval from a finished turn remains on the canvas", async t => {
  const ws = new Workspace(folder(t), async () => ({}), () => {});
  const chat = ws.chat(ws.mainChat("pip"));
  const approval = { id: "root", component: "ApprovalCard", title: "Review", approveAction: { event: { name: "approve" } } };
  chat.messages.push({ role: "user", text: "old" }, { role: "assistant", time: Date.now(), text: "Review", a2uiSurfaces: [
    { surfaceId: "vote", components: [approval], dataModel: {} },
  ] });
  await ws.changeMainFork(chat.id, "clear");
  assert.equal(chat.canvasClear.before, 1);
});

test("migration gives each bot's creator a private Main chat and preserves every existing conversation", async t => {
  const dir = folder(t);
  const legacy = { id: "before", botId: "pip", title: "Main chat", messages: [{ role: "user", text: "A project" }], projectId: "p" };
  writeFileSync(join(dir, "workspace.json"), JSON.stringify({ bots: [starterBots[0], { ...starterBots[1], createdBy: "member" }], chats: [legacy, { ...legacy, id: "member-thread", createdBy: "member" }], runs: [] }));
  const open = () => new Workspace(dir, async () => ({}), () => {});
  const ws = open();
  const rows = ws.state.chats.filter(c => c.main);
  assert.deepEqual(rows.map(c => [c.botId, c.createdBy]).sort(), [["pip", undefined], ["pip", "member"], ["scout", "member"]]);
  // Kept as it was, plus the times the Threads list orders by, filled once from what it held (desktop/chat-times.mjs).
  const { createdAt, completedAt, ...kept } = ws.chat("before");
  assert.deepEqual(kept, legacy);
  assert.ok(Number.isFinite(createdAt) && Number.isFinite(completedAt));
  const id = ws.mainChat("pip");
  const other = ws.mainChat("pip", "member");
  const created = ws.addBot({ name: "A", role: "Helper", instructions: "Help" });
  const copy = ws.agents.duplicateBot(created);
  for (const botId of [created, copy]) assert.ok(ws.state.chats.some(c => c.main && c.botId === botId));
  const newId = ws.createChat("pip");
  assert.equal(new Set([id, newId, other, "before"]).size, 4);
  assert.equal(ws.chat(other).createdBy, "member");
  assert.throws(() => ws.agents.renameChat(id, "Something else"), /Main chat/);
  const reopened = open();
  assert.equal(reopened.mainChat("pip"), id);
  assert.equal(reopened.mainChat("pip", "member"), other);
  assert.equal(reopened.state.chats.length, ws.state.chats.length);
});

test("Main chat keeps its address through compact, provider changes, a fork, reset and restart", async t => {
  const dir = folder(t);
  const opened = [], compacted = [], prompts = [];
  const registry = new Providers(["copilot", "codex"].map(id => new class extends ModelProvider {
    id = id;
    name = id;
    async status() { return { connected: true }; }
    async models() { return [{ id: "model", name: "Model", available: true }]; }
    async openSession(spec) {
      opened.push({ provider: id, spec });
      return new class extends ProviderSession {
        async inventory() { return buildInventory({ name: id, compact: true }); }
        async compact() { compacted.push(spec.sessionId); }
        resolvePrompt(...args) { return resolvePrompt(this, ...args); }
        // (It answers the message, the last paragraph: a transcript Botkins sends before one isn't repeated.)
        async send({ prompt }) { prompts.push(prompt); return { text: "reply to " + prompt.split("\n\n").at(-1) }; }
      }();
    }
  }()));
  const load = () => new Workspace(dir, registry, () => {});
  let ws = load();
  ws.setPreferences({ harness: "provider" });
  const id = ws.state.chats.find(c => c.main && c.botId === "pip")?.id;
  assert.ok(id, "migration supplied a Main chat");
  const chat = ws.chat(id);
  await ws.send(id, "original only");
  const initialSession = opened.at(-1).spec.sessionId;
  const beforeClear = structuredClone(chat);
  await ws.changeMainFork(id, "clear");
  const { canvasClear, ...untouched } = chat;
  assert.deepEqual(untouched, beforeClear);
  assert.equal(canvasClear.before, chat.messages.length);
  assert.equal(canvasPage(chat.messages, 0, canvasClear.before).messages.length, 0);
  assert.equal(chat.title, "Main chat");
  const delivery = { text: "Signal waiting for a reply", from: "Pip", time: Date.now() };
  chat.posted = [delivery];
  await ws.compact(id);
  assert.deepEqual(chat.posted, [delivery], "native compaction did not consume a delivered signal");
  assert.equal(ws.state.runs[0].chatId, id);
  assert.deepEqual(compacted, [id]);
  // A fork is a new chat holding the Main chat up to that message. The Main chat keeps no forks.
  assert.equal(chat.forks, undefined);
  await assert.rejects(ws.changeMainFork(id, "fork", 1), /new chat/);
  const forked = await ws.forkChat(id, 1);
  assert.notEqual(forked, id);
  assert.ok(!ws.chat(forked).main);
  assert.deepEqual(ws.chat(forked).messages.map(m => m.text), ["original only", "reply to original only"]);
  assert.deepEqual(ws.chat(forked).forkedFrom, { chatId: id, messageIndex: 1 });
  assert.equal(chat.forks, undefined, "forking leaves the Main chat as it was");
  await ws.send(forked, "fork only");
  await ws.setModel("chat", forked, { provider: "codex", model: "model" });
  await ws.send(forked, "continue");
  assert.equal(opened.at(-1).provider, "codex");
  // The fork's conversation comes with the new session's first message, never in its system prompt.
  assert.doesNotMatch(opened.at(-1).spec.instructions, /earlier-conversation|fork only/);
  assert.match(prompts.at(-1), /<earlier-conversation>[\s\S]*fork only[\s\S]*<\/earlier-conversation>\n\ncontinue$/);
  await ws.send(id, "fork only");
  assert.equal(opened.filter(row => row.provider === "copilot").at(-1).spec.sessionId, initialSession);
  const visible = canvasPage(chat.messages, 0, canvasClear.before).messages;
  assert.equal(visible[0].text, "fork only");
  assert.match(visible.at(-1).text, /Signal waiting for a reply/);
  await ws.changeMainFork(id, "show");
  // Reset clears the bot's context and keeps the conversation on screen.
  await ws.changeMainFork(id, "reset");
  assert.equal(chat.forks, undefined, "reset adds no fork");
  assert.ok(chat.messages.some(m => m.text === "fork only"), "earlier messages stay visible");
  assert.equal(chat.messages.at(-1).role, "command");
  await ws.send(id, "after reset");
  assert.doesNotMatch(opened.at(-1).spec.instructions, /earlier-conversation|fork only/);
  assert.doesNotMatch(prompts.at(-1), /earlier-conversation|fork only/);
  ws = load();
  assert.equal(ws.mainChat("pip"), id);
  assert.equal(chatPart(ws.snapshot(), id).messages.at(-1).text, "reply to after reset");
  await ws.send(id, "still on fork");
  assert.doesNotMatch(prompts.at(-1), /fork only/, "the cleared context stays cleared after a restart");
  ws.chat(id).posted = [delivery];
  await ws.send(id, "Answer that signal");
  assert.match(prompts.at(-1), /Since your last turn[\s\S]*Signal waiting for a reply/);
  assert.equal(ws.chat(id).posted, undefined);
  assert.equal(ws.chat(id).messages.some(m => m.text === "/compact"), false, "compacting never appends a /compact user bubble");
  assert.equal(ws.state.chats.filter(c => c.main && c.botId === "pip").length, 1, "the fork never made a second Main chat");
});

test("a Main chat that kept forks from before can still switch back to one", async t => {
  const dir = folder(t);
  const ws = new Workspace(dir, async () => ({}), () => {});
  const chat = ws.chat(ws.mainChat("pip"));
  Object.assign(chat, { activeFork: "b", forks: [{ id: "a", name: "Original" }, { id: "b", name: "Fork 2" }], messages: [{ role: "user", text: "fork b" }], savedForks: { a: { messages: [{ role: "user", text: "fork a" }] } } });
  await ws.changeMainFork(chat.id, "switch", "a");
  assert.equal(chat.activeFork, "a");
  assert.deepEqual(chat.messages.map(m => m.text), ["fork a"]);
});

test("a Main chat is only replaced when its person archives or deletes it; /new and /clear clear its context in place", async t => {
  const dir = folder(t);
  const prompts = [];
  const registry = new Providers([new class extends ModelProvider {
    id = "copilot";
    name = "copilot";
    async status() { return { connected: true }; }
    async models() { return [{ id: "model", name: "Model", available: true }]; }
    async openSession() {
      return new class extends ProviderSession {
        async inventory() { return buildInventory({ name: "copilot" }); }
        resolvePrompt(...args) { return resolvePrompt(this, ...args); }
        async send({ prompt }) { prompts.push(prompt); return { text: "ok" }; }
      }();
    }
  }()]);
  const ws = new Workspace(dir, registry, () => {});
  const id = ws.mainChat("pip");
  const member = ws.mainChat("pip", "m_1");
  await ws.send(id, "remember the plan");
  for (const typed of ["/new", "/clear"]) {
    await ws.submit(id, typed);
    assert.equal(ws.mainChat("pip"), id, typed + " keeps the same Main chat");
    assert.ok(ws.chat(id).messages.some(m => m.text === "remember the plan"), typed + " keeps the messages on screen");
    assert.equal(ws.chat(id).forks, undefined, typed + " adds no fork");
  }
  await ws.send(id, "what plan?");
  assert.doesNotMatch(prompts.at(-1), /remember the plan/, "the bot starts fresh after /new");
  assert.equal(ws.state.chats.filter(c => c.main && c.botId === "pip" && !c.createdBy).length, 1);
  // A task notice goes to the owner's Main chat, never to a member's.
  const target = ws.state.chats.find(c => c.botId === "pip" && c.main && !c.createdBy);
  assert.equal(target.id, id);
  // Archiving retires it: it stays as an ordinary chat, and the next visit makes a new Main chat.
  ws.agents.setChatFlags(id, { archived: true });
  const retired = ws.chat(id);
  assert.ok(!retired.main && retired.archived);
  assert.ok(retired.messages.some(m => m.text === "remember the plan"));
  const next = ws.mainChat("pip");
  assert.notEqual(next, id);
  ws.agents.setChatFlags(id, { archived: false });
  assert.equal(ws.mainChat("pip"), next, "restoring the old one never makes two Main chats");
  assert.equal(ws.mainChat("pip", "m_1"), member, "another person's Main chat is untouched");
  // Deleting is allowed too.
  await ws.agents.deleteChat(next);
  const third = ws.mainChat("pip");
  assert.ok(![id, next].includes(third));
  assert.equal(ws.state.chats.filter(c => c.main && c.botId === "pip" && !c.createdBy).length, 1);
});

test("/reload-tools reconnects a chat's tools: its harness starts afresh at the next turn, and the conversation stays", async t => {
  const dir = folder(t);
  const opened = [], released = [];
  const registry = new Providers([new class extends ModelProvider {
    id = "copilot";
    name = "copilot";
    async status() { return { connected: true }; }
    async models() { return [{ id: "model", name: "Model", available: true }]; }
    async releaseSession(id) { released.push(id); }
    async openSession(spec) {
      opened.push(spec.sessionId);
      return new class extends ProviderSession {
        async inventory() { return buildInventory({ name: "copilot" }); }
        resolvePrompt(...args) { return resolvePrompt(this, ...args); }
        async send() { return { text: "ok" }; }
      }();
    }
  }()]);
  const ws = new Workspace(dir, registry, () => {});
  const id = ws.mainChat("pip");
  await ws.send(id, "first");
  const before = ws.chat(id).messages.length;
  await ws.submit(id, "/reload-tools");
  assert.ok(released.length >= 1, "the chat's session was let go");
  assert.equal(ws.mainChat("pip"), id);
  assert.equal(ws.chat(id).messages.length, before + 1, "one line says the tools were reloaded");
  assert.match(ws.chat(id).messages.at(-1).text, /Tools reloaded/);
  assert.ok(!ws.state.runs.some(r => r.chatId === id && r.title === "/reload-tools"), "no turn of the model ran for it");
  await ws.send(id, "after");
  assert.equal(ws.chat(id).messages.at(-1).text, "ok");
  // Every chat of a bot, from the command line's `bots reload-tools`.
  ws.reloadBotTools("pip");
  assert.throws(() => ws.reloadBotTools("nobody"));
});
