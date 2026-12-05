// A provider's content filter cuts a reply off: the turn goes on once on another configured model
// whose provider is different, the chat says which, and only a second block ends as Needs you.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import { ModelProvider, ProviderSession, Providers } from "../desktop/providers/index.mjs";
import { filterFallback, isContentFilterError } from "../desktop/workspace.mjs";

class Filtering extends ModelProvider {
  constructor(id, { filter = 0, models = [{ id: "m1", name: id + " One", available: true }] } = {}) {
    super();
    Object.assign(this, { id, name: id, filter, list: models, prompts: [] });
  }
  async status() { return { installed: true, connected: true, signIn: null, signOut: false }; }
  async models() { return this.list.map((m) => ({ ...m, provider: this.id, efforts: m.efforts ?? [] })); }
  async openSession(spec) {
    const provider = this;
    return new class extends ProviderSession {
      id = spec.sessionId;
      async send({ prompt }) {
        provider.prompts.push(prompt);
        if (provider.filter > 0) {
          provider.filter--;
          throw new Error("Provider finish_reason: content_filter");
        }
        return { text: provider.id + " answered" };
      }
      async currentModel() { return { model: spec.model.model }; }
    }();
  }
  async deleteSession() {}
}

function setup(t, a, b) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-filter-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const ws = new Workspace(dir, new Providers([a, b]), () => {});
  ws.setPreferences({ harness: "provider" });
  return ws;
}

test("every path that reports a content filter is recognized, and nothing else is", () => {
  for (const message of [
    "Provider finish_reason: content_filter", // pi-ai openai-completions (Pi, OMP, Botkins harness)
    "Provider stopped with: sensitive", // pi-ai anthropic-messages
    "The model refused to complete the request", // pi-ai anthropic-messages refusal
    "Provider stopped with: SAFETY", // pi-ai google
    "Provider stopped with: PROHIBITED_CONTENT",
    "Copilot declined to answer this.", // ACP refusal
    "The response was filtered due to the prompt triggering content filter policy", // Azure/Copilot
  ]) assert.ok(isContentFilterError(new Error(message)), message);
  assert.ok(isContentFilterError({ message: "x", data: { finishReason: "content_filter" } }), "Copilot session.error data");
  for (const message of ["Provider finish_reason: network_error", "Provider stopped with: MAX_TOKENS", "rate limited", "session disconnected"])
    assert.equal(isContentFilterError(new Error(message)), false, message);
});

test("the fallback is a configured, available model on another provider and route", () => {
  const catalog = [
    { id: "neon", provider: "copilot", available: true, efforts: [] },
    { id: "opus", provider: "claude", available: true, efforts: ["high"] },
    { id: "astra", provider: "codex", available: false, efforts: [] },
  ];
  const of = (c) => c.provider ?? "copilot";
  const from = { provider: "copilot", model: "neon" };
  assert.deepEqual(filterFallback(from, [from, { provider: "codex", model: "astra" }, { provider: "claude", model: "opus", reasoningEffort: "high" }], catalog, of),
    { provider: "claude", model: "opus", reasoningEffort: "high" }, "skips the same provider and an unavailable model");
  assert.equal(filterFallback(from, [from, { model: "neon" }], catalog, of), null, "never the same provider route");
  assert.equal(filterFallback({ provider: "claude", model: "opus" }, [{ provider: "copilot", model: "neon" }], catalog, of, "copilot"), null,
    "a model hosted through Copilot never falls back onto Copilot itself");
  assert.equal(filterFallback(from, [undefined, null], catalog, of), null);
});

test("a filtered turn goes on once on the default model of another provider, and the chat says which", async (t) => {
  const a = new Filtering("copilot", { filter: 1 });
  const b = new Filtering("claude");
  const ws = setup(t, a, b);
  await ws.setModel("global", null, { provider: "claude", model: "m1" });
  const id = ws.createChat("pip");
  await ws.setModel("chat", id, { provider: "copilot", model: "m1" });
  await ws.send(id, "Merge the PR");
  const run = ws.state.runs[0];
  assert.equal(run.status, "Completed");
  assert.equal(a.prompts.length, 1);
  assert.equal(b.prompts.length, 1);
  const messages = ws.chat(id).messages;
  assert.equal(messages.at(-1).text, "claude answered");
  const note = messages.find((m) => m.role === "command" && m.runId === run.id);
  assert.match(note?.text ?? "", /copilot One's provider blocked this reply with its content filter, so claude One is answering instead\./);
  assert.deepEqual(ws.chat(id).model, { provider: "copilot", model: "m1" }, "the chat keeps its own model");

  // The next message runs on the chat's own model again.
  await ws.send(id, "Next");
  assert.equal(a.prompts.length, 2);
});

test("a second block, or no other provider to try, ends as Needs you with the filter named", async (t) => {
  const a = new Filtering("copilot", { filter: 1 });
  const b = new Filtering("claude", { filter: 1 });
  const ws = setup(t, a, b);
  await ws.setModel("global", null, { provider: "claude", model: "m1" });
  const id = ws.createChat("pip");
  await ws.setModel("chat", id, { provider: "copilot", model: "m1" });
  await ws.send(id, "Merge the PR");
  assert.equal(ws.state.runs[0].status, "Needs you");
  assert.match(ws.state.runs[0].detail, /copilot One and claude One were both blocked by their providers' content filters/);
  assert.equal(a.prompts.length + b.prompts.length, 2, "one retry, never more");

  const c = new Filtering("copilot", { filter: 1 });
  const d = new Filtering("claude");
  const only = setup(t, c, d);
  await only.setModel("global", null, { provider: "copilot", model: "m1" });
  const solo = only.createChat("pip");
  await only.send(solo, "Merge the PR");
  assert.equal(only.state.runs[0].status, "Needs you", "the only configured model is on the filtered provider");
  assert.match(only.state.runs[0].detail, /copilot One's provider blocked this reply .* no model on another provider/);
  assert.equal(d.prompts.length, 0, "no model the person didn't configure is ever picked");
});

test("the Copilot runtime's own words and its session.error shape, with no finish reason, are a content filter", () => {
  // The exact message from the Copilot runtime (@microsoft/copilot-sdk 2.0.1) that stopped a task.
  const copilot = "The model returned no content because the response was blocked by content filtering.";
  assert.ok(isContentFilterError(new Error(copilot)));
  // How providers/copilot/index.mjs rejects a session.error: the message, and ErrorData with no finish reason.
  assert.ok(isContentFilterError(Object.assign(new Error(copilot), { data: { errorType: "model_call", message: copilot, statusCode: 200 } })));
  assert.ok(isContentFilterError(Object.assign(new Error("Request failed"), { data: { errorType: "content_filter", message: "Request failed" } })));
  assert.ok(isContentFilterError(Object.assign(new Error("Request failed"), { data: { errorType: "model_call", providerErrorCode: "content_filter" } })));
  assert.equal(isContentFilterError(Object.assign(new Error("Request failed"), { data: { errorType: "rate_limit", statusCode: 429 } })), false);
});

test("a Copilot content filter, after some streamed text, goes on with the cut-off text dropped and the switch shown in Work", async (t) => {
  const copilot = "The model returned no content because the response was blocked by content filtering.";
  const a = new Filtering("copilot");
  const b = new Filtering("claude");
  const ws = setup(t, a, b);
  // Copilot's session streams half a reply, then its session.error arrives.
  a.openSession = async (spec) => new class extends ProviderSession {
    id = spec.sessionId;
    listeners = new Set();
    on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }
    async send({ prompt }) {
      a.prompts.push(prompt);
      for (const fn of this.listeners) fn({ type: "assistant.message_delta", data: { messageId: "m", deltaContent: "Here is the first half of the pl" } });
      throw Object.assign(new Error(copilot), { data: { errorType: "model_call", message: copilot } });
    }
    async currentModel() { return { model: spec.model.model }; }
  }();
  await ws.setModel("global", null, { provider: "claude", model: "m1" });
  const id = ws.createChat("pip");
  await ws.setModel("chat", id, { provider: "copilot", model: "m1" });
  await ws.send(id, "Write the plan");
  const run = ws.state.runs[0];
  assert.equal(run.status, "Completed");
  const messages = ws.chat(id).messages;
  assert.ok(!messages.some((m) => /first half/.test(m.text ?? "")), "the cut-off text is never kept");
  assert.equal(messages.at(-1).text, "claude answered");
  assert.match(b.prompts[0], /Write the plan/);
  assert.doesNotMatch(b.prompts[0], /first half|Continue the unfinished reply/, "the fallback answers afresh");
  // Work: a Botkins note among the run's steps, and the switch on the run.
  const step = run.steps.find((s) => s.name === "Botkins");
  assert.match(step?.label ?? "", /copilot One's provider blocked this reply with its content filter, so claude One is answering instead\./);
  assert.deepEqual(run.fallbacks, [{ botId: "pip", from: "copilot One", to: "claude One", reason: "content_filter" }]);
});

test("a group member that is filtered goes on once on another model, and the other member still answers", async (t) => {
  const a = new Filtering("copilot", { filter: 1 });
  const b = new Filtering("claude");
  const ws = setup(t, a, b);
  await ws.setModel("global", null, { provider: "claude", model: "m1" });
  ws.state.bots.find((bot) => bot.id === "pip").model = { provider: "copilot", model: "m1" };
  ws.state.bots.find((bot) => bot.id === "scout").model = { provider: "claude", model: "m1" };
  const id = ws.createGroupChat(["pip", "scout"]);
  await ws.send(id, "Hello both");
  const run = ws.state.runs[0];
  assert.equal(run.status, "Completed");
  assert.ok(!run.failures?.length, "no member failed");
  const replies = ws.chat(id).messages.filter((m) => m.role === "assistant").map((m) => [m.botId, m.text]);
  assert.deepEqual(replies, [["pip", "claude answered"], ["scout", "claude answered"]]);
  assert.equal(a.prompts.length, 1, "pip's filtered model is tried once");
  assert.match(ws.chat(id).messages.find((m) => m.role === "command")?.text ?? "", /so claude One is answering instead/);
  assert.equal(run.fallbacks?.[0]?.botId, "pip");
});

test("a group member filtered twice fails with both models named, and the rest of the group answers", async (t) => {
  const a = new Filtering("copilot", { filter: 1 });
  const b = new Filtering("claude", { filter: 1 });
  const ws = setup(t, a, b);
  await ws.setModel("global", null, { provider: "claude", model: "m1" });
  ws.state.bots.find((bot) => bot.id === "pip").model = { provider: "copilot", model: "m1" };
  ws.state.bots.find((bot) => bot.id === "scout").model = { provider: "claude", model: "m1" };
  const id = ws.createGroupChat(["pip", "scout"]);
  await ws.send(id, "Hello both");
  const run = ws.state.runs[0];
  assert.equal(run.status, "Completed", "one member answered");
  assert.equal(run.failures?.length, 1);
  assert.equal(run.failures[0].botId, "pip");
  assert.match(run.failures[0].detail, /copilot One and claude One were both blocked/);
});

test("the Copilot provider reports a filtered turn: its session.error, and a usage flag with no error", async (t) => {
  const { fakeClient } = await import("./fake-copilot.mjs");
  const copilot = "The model returned no content because the response was blocked by content filtering.";
  const ways = {
    // The runtime's session.error with the exact words, and ErrorData with no finish reason.
    error: (session) => { session.emit({ type: "session.error", data: { errorType: "model_call", message: copilot } }); return null; },
    // A turn that ends normally, but whose last model call says its content filter triggered.
    usage: (session) => { session.emit({ type: "assistant.usage", data: { model: "m", inputTokens: 1, outputTokens: 1, contentFilterTriggered: true, finishReason: "content_filter" } }); return { data: { content: "Here is the first half of the pl" } }; },
  };
  for (const [way, act] of Object.entries(ways)) {
    const dir = mkdtempSync(join(tmpdir(), "botkins-filter-copilot-"));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const { client } = fakeClient(async (_id, _options, session) => act(session));
    const ws = new Workspace(dir, client, () => {}, () => ({ kind: "reject" }));
    t.after(() => ws.close());
    const id = ws.createChat(ws.state.bots[0].id);
    await ws.send(id, "Write the plan");
    const run = ws.state.runs[0];
    // Only Copilot is configured here, so there is no other provider to try: the turn stops and says why.
    assert.equal(run.status, "Needs you", way);
    assert.match(run.detail, /provider blocked this reply with its content filter, and no model on another provider/, way);
    assert.ok(!ws.chat(id).messages.some((m) => m.role === "assistant" && /first half/.test(m.text)), way + ": no cut-off reply kept");
  }
});
