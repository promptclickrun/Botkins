// Tool loading "auto" (tool-defer.mjs toolLoadingFor): the Botkins harness finds its extra tools on
// demand by default, every other harness keeps loading all of them up front, and an explicit
// "always" or "deferred" applies to every harness. Covers the default per harness, same-turn
// discovery (Claude gateway tool references and the bridge's tool_call), the cache-stable tool
// prefix, routine pinning, denied tools, and the eager tool-schema measure Usage reports.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Workspace } from "./starter.mjs";
import {
  AUTO_DEFERRED_HARNESSES,
  BRIDGE_TOOL_NAMES,
  DEFAULT_TOOL_LOADING,
  resolveDeferralMode,
  toolLoadingFor,
  toolLoadingField,
} from "../desktop/tool-defer.mjs";
import { ClaudeDeferralRegistry } from "../desktop/harness/claude-defer.mjs";
import { frames, toolNames } from "../desktop/harness/claude.mjs";
import { deferralFor } from "../desktop/providers/botkins/deferral.mjs";
import { payloadTools, requestToolSchema } from "../desktop/tool-schema-size.mjs";
import { timingHooks } from "../desktop/providers/botkins/capabilities/timing.capability.mjs";
import { PROTOCOL } from "../desktop/providers/botkins/ipc.mjs";

const fakeClient = {
  start: async () => {},
  stop: async () => {},
  listModels: async () => [],
  createSession: async () => ({ sendAndWait: async () => ({}), destroy: async () => {}, on: () => () => {} }),
};

function makeWorkspace(t) {
  const dir = mkdtempSync(join(tmpdir(), "bk-defer-default-"));
  const ws = new Workspace(dir, () => fakeClient, () => {});
  t.after(() => {
    try { ws.sqlite?.close?.(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  });
  return ws;
}

const CLAUDE = { model: "claude-sonnet-4-6", source: "botkins-claude" };
const asAnthropic = (tool) => ({ name: tool.name, description: tool.description ?? "", input_schema: tool.parameters ?? { type: "object" } });

test("auto is the default: on demand on the Botkins harness only; always and deferred apply to every harness", () => {
  assert.equal(DEFAULT_TOOL_LOADING, "auto");
  assert.deepEqual([...AUTO_DEFERRED_HARNESSES], ["botkins"]);
  assert.equal(toolLoadingField(undefined), "auto", "a missing legacy setting reads as auto");
  assert.equal(toolLoadingField("legacy-defer"), "auto");
  assert.equal(toolLoadingField("always"), "always", "a saved always is kept as a choice");
  assert.equal(toolLoadingField("deferred"), "deferred");

  for (const settings of [{}, { toolLoading: "auto" }, null]) {
    assert.equal(toolLoadingFor(settings, "botkins"), "deferred");
    for (const other of ["pi", "omp", "copilot", "claude", "codex", "opencode", "ollama", ""]) {
      assert.equal(toolLoadingFor(settings, other), "always", `${other} keeps loading tools up front under auto`);
    }
  }
  for (const harness of ["botkins", "pi", "copilot", "codex"]) {
    assert.equal(toolLoadingFor({ toolLoading: "always" }, harness), "always");
    assert.equal(toolLoadingFor({ toolLoading: "deferred" }, harness), "deferred");
  }

  // The mode each harness gets with no setting at all.
  assert.equal(resolveDeferralMode({ providerId: "botkins", model: CLAUDE, hasDeferred: true }), "claude-gateway");
  assert.equal(resolveDeferralMode({ providerId: "botkins", model: { model: "gpt-5.4", source: "chatgpt" }, hasDeferred: true }), "bridge");
  assert.equal(resolveDeferralMode({ providerId: "pi", model: CLAUDE, hasDeferred: true }), "all");
  assert.equal(resolveDeferralMode({ providerId: "copilot", model: { model: "claude-opus-4-7", source: "claude" }, hasDeferred: true }), "all");
  assert.equal(resolveDeferralMode({ providerId: "botkins", model: CLAUDE, settings: { toolLoading: "always" }, hasDeferred: true }), "all");
});

test("a fresh workspace defers on Botkins-harness turns (direct and routed alike) and loads every tool up front elsewhere", (t) => {
  const ws = makeWorkspace(t);
  assert.equal(ws.state.settings.toolLoading, "auto");
  const bot = ws.state.bots[0];
  const chat = ws.chat(ws.createChat(bot.id));
  const run = { id: "r-auto", chatId: chat.id, botId: bot.id, status: "Working", steps: [] };

  // A Botkins Router turn reaches prepareTurnTools as the picked pool model on the runner's provider: the same call.
  const botkinsClaude = ws.prepareTurnTools(bot, chat, run, null, { provider: { id: "botkins" }, model: CLAUDE, claudeSessionKey: chat.id });
  assert.equal(botkinsClaude.mode, "claude-gateway");
  assert.ok(botkinsClaude.exposed.some((tool) => tool.name === "tool_search"), "tool_search is up front");
  assert.ok(botkinsClaude.deferredTools.length > 0);
  assert.match(botkinsClaude.deferredPromptLine, /tool_search/);

  const botkinsGpt = ws.prepareTurnTools(bot, chat, run, null, { provider: { id: "botkins" }, model: { model: "gpt-5.4", source: "chatgpt" } });
  assert.equal(botkinsGpt.mode, "bridge");
  assert.deepEqual(botkinsGpt.exposed.filter((tool) => BRIDGE_TOOL_NAMES.has(tool.name)).map((tool) => tool.name).sort(), ["tool_call", "tool_get", "tool_search"]);
  assert.ok(!botkinsGpt.exposed.some((tool) => tool.name === "routine_create"), "an on-demand tool isn't listed");

  for (const [id, model] of [["pi", CLAUDE], ["copilot", { model: "claude-opus-4-7", source: "claude" }], ["codex", { model: "gpt-5.4" }], ["claude", { model: "claude-sonnet-4-6" }]]) {
    const prep = ws.prepareTurnTools(bot, chat, run, null, { provider: { id }, model, claudeSessionKey: chat.id });
    assert.equal(prep.mode, "all", `${id} keeps loading every tool up front`);
    assert.ok(prep.exposed.some((tool) => tool.name === "routine_create"));
  }

  // The Botkins harness's own fallback (a spec still carrying defer: "auto") takes the same answer.
  const spec = deferralFor({ model: CLAUDE, toolLoading: "auto" }, [
    { name: "bash", defer: "never" },
    { name: "routine_create", defer: "auto" },
  ]);
  assert.equal(spec.mode, "claude-gateway");
  assert.deepEqual(spec.deferred, ["routine_create"]);
  assert.equal(deferralFor({ model: CLAUDE, toolLoading: "always" }, [{ name: "bash" }, { name: "routine_create", defer: "auto" }]).mode, "all");
});

test("explicit always and deferred survive a restart, and the session basis follows the harness's effective loading", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "bk-defer-restart-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const first = new Workspace(dir, async () => ({}), () => {});
  first.setPreferences({ toolLoading: "always" });
  assert.equal(new Workspace(dir, async () => ({}), () => {}).state.settings.toolLoading, "always");
  first.setPreferences({ toolLoading: "deferred" });
  assert.equal(new Workspace(dir, async () => ({}), () => {}).state.settings.toolLoading, "deferred");
  first.setPreferences({ toolLoading: "auto" });
  const ws = new Workspace(dir, async () => ({}), () => {});
  assert.equal(ws.state.settings.toolLoading, "auto");

  // Switching auto → always changes a Botkins session's basis (it really loads otherwise) but not a Pi session's.
  const bot = ws.state.bots[0];
  const chat = ws.chat(ws.createChat(bot.id));
  const basis = (id) => ws.sessionPrompt(chat, bot, { id }, CLAUDE, "basis-" + id).record.basis;
  const before = { botkins: basis("botkins"), pi: basis("pi") };
  ws.state.settings.toolLoading = "always";
  assert.notEqual(basis("botkins"), before.botkins);
  assert.equal(basis("pi"), before.pi);
});

test("Claude gateway: tool_search loads a tool in the same turn by reference, and the cached tool prefix stays byte-identical", (t) => {
  const ws = makeWorkspace(t);
  const bot = ws.state.bots[0];
  const chat = ws.chat(ws.createChat(bot.id));
  const run = { id: "r-ref", chatId: chat.id, botId: bot.id, status: "Working", steps: [] };
  const prep = ws.prepareTurnTools(bot, chat, run, null, { provider: { id: "botkins" }, model: CLAUDE, claudeSessionKey: "s-ref" });
  assert.equal(prep.mode, "claude-gateway");

  const registry = new ClaudeDeferralRegistry();
  registry.setPolicy("s-ref", {
    enabled: true,
    alwaysTools: [...prep.alwaysTools.map((tool) => tool.name), "tool_search"],
    deferredTools: prep.deferredTools.map((tool) => tool.name),
    disabledTools: [],
  });
  const listed = prep.exposed.map(asAnthropic);
  // Request 1 of the turn: the person's message.
  const one = registry.prepareRequest("s-ref", { model: CLAUDE.model, tools: listed, messages: [{ role: "user", content: "make me a daily routine" }] });
  assert.equal(one.active, true);
  assert.equal(one.body.tools.find((tool) => tool.name === "routine_create")?.defer_loading, true, "routine_create is on demand");
  assert.equal(one.body.tools.find((tool) => tool.name === "tool_search")?.defer_loading, undefined, "tool_search is up front");
  const deferredIdx = one.body.tools.findIndex((tool) => tool.defer_loading);
  assert.ok(deferredIdx >= 0);

  // The model calls tool_search; the gateway's answer names the tool, and the next request of the SAME turn
  // (a tool result, no new user message) carries a tool_reference block for it.
  const found = registry.search("s-ref", { query: "routine create" });
  assert.ok(found.tool_references.includes("routine_create"), JSON.stringify(found.tool_references));
  const names = toolNames(one.body.tools);
  const history = [
    { role: "user", content: "make me a daily routine" },
    { role: "assistant", content: [{ type: "tool_use", id: "toolu_s1", name: "tool_search", input: { query: "routine create" } }] },
    { role: "user", content: [{ type: "tool_result", tool_use_id: "toolu_s1", content: JSON.stringify(found) }] },
  ];
  const turns = frames(history, names, { availableTools: new Set(one.body.tools.map((tool) => tool.name)) });
  const result = turns.at(-1).message.content[0];
  assert.ok(result.content.some((block) => block.type === "tool_reference" && block.tool_name === names.native("routine_create")));
  assert.ok(!history.slice(1).some((m) => m.role === "user" && typeof m.content === "string"), "no other user message");

  // Request 2: same tools array, byte for byte, so the cached prefix holds.
  const two = registry.prepareRequest("s-ref", { model: CLAUDE.model, tools: [...listed].reverse(), messages: turns.map((turn) => turn.message) });
  assert.equal(JSON.stringify(two.body.tools), JSON.stringify(one.body.tools), "discovery leaves the tools prefix unchanged");

  // A tool new to the session appends with defer_loading and leaves every earlier entry as it was.
  registry.setPolicy("s-ref", {
    enabled: true,
    alwaysTools: [...prep.alwaysTools.map((tool) => tool.name), "tool_search"],
    deferredTools: [...prep.deferredTools.map((tool) => tool.name), "a_late_tool"],
    disabledTools: [],
  });
  // A name that sorts first still goes last: the first N entries are the earlier request's, byte for byte.
  const three = registry.prepareRequest("s-ref", { model: CLAUDE.model, tools: [{ name: "a_late_tool", description: "Late", input_schema: { type: "object" } }, ...listed] });
  const n = one.body.tools.length;
  assert.equal(JSON.stringify(three.body.tools.slice(0, n)), JSON.stringify(one.body.tools), "the cached prefix is unchanged and in order");
  assert.deepEqual(three.body.tools.slice(n).map((tool) => [tool.name, tool.defer_loading]), [["a_late_tool", true]], "the new tool is appended");
});

test("bridge: tool_search then tool_call runs a deferred tool in the same turn; a denied tool can be neither found nor run", async (t) => {
  const ws = makeWorkspace(t);
  const bot = ws.state.bots[0];
  ws.setBotToolPolicy(bot.id, "workflows", "off", { scope: "family" });
  const chat = ws.chat(ws.createChat(bot.id));
  const run = { id: "r-bridge", chatId: chat.id, botId: bot.id, status: "Working", steps: [] };
  // A live turn: the tool runs only while its turn is the chat's active one.
  const task = { stopped: false };
  ws.active.set(chat.id, task);
  const prep = ws.prepareTurnTools(bot, chat, run, task, { provider: { id: "botkins" }, model: { model: "gpt-5.4", source: "chatgpt" } });
  assert.equal(prep.mode, "bridge");
  const by = new Map(prep.exposed.map((tool) => [tool.name, tool]));

  const search = await by.get("tool_search").handler({ query: "routine list" });
  assert.ok(search.results.some((r) => r.name === "routine_list"), JSON.stringify(search.results.map((r) => r.name)));
  const listed = await by.get("tool_call").handler({ name: "routine_list", args: {} });
  assert.ok(listed !== undefined, "routine_list ran through tool_call");

  const denied = await by.get("tool_search").handler({ query: "workflow", family: "workflows" });
  assert.deepEqual(denied.results, [], "an Off tool can't be found");
  await assert.rejects(() => by.get("tool_call").handler({ name: "workflow_list", args: {} }), /not (allowed|available)/);
  assert.ok(!prep.exposed.some((tool) => tool.name === "workflow_list"));
});

test("a routine on the Botkins harness keeps its recently used tools up front; a denied one stays out", (t) => {
  const ws = makeWorkspace(t);
  const bot = ws.state.bots[0];
  ws.setBotToolPolicy(bot.id, "board", "off", { scope: "family" });
  const rtChat = { id: "c-rt", botId: bot.id, title: "Daily", routine: { id: "rt", name: "Daily" }, messages: [] };
  ws.state.runs.unshift({
    id: "r-prev",
    chatId: rtChat.id,
    botId: bot.id,
    scheduleId: "rt",
    status: "Completed",
    time: Date.now() - 10_000,
    steps: [{ id: "s1", name: "routine_list", status: "Done" }, { id: "s2", name: "board_list", status: "Done" }],
  });
  const rtRun = { id: "r-now", chatId: rtChat.id, botId: bot.id, scheduleId: "rt", steps: [] };
  const prep = ws.prepareTurnTools(bot, rtChat, rtRun, null, { provider: { id: "botkins" }, model: CLAUDE, claudeSessionKey: "s-rt" });
  assert.equal(prep.mode, "claude-gateway");
  assert.ok(prep.alwaysTools.some((tool) => tool.name === "routine_list"), "a recently used tool is up front");
  assert.ok(!prep.alwaysTools.some((tool) => tool.name === "board_list"), "a denied tool isn't pinned");
  assert.ok(!prep.deferredTools.some((tool) => tool.name === "board_list"), "nor found on demand");
});

test("deferred loading cuts the tool schemas a Botkins session's first outbound request carries in full", (t) => {
  const ws = makeWorkspace(t);
  const bot = ws.state.bots[0];
  const chat = ws.chat(ws.createChat(bot.id));
  const run = { id: "r-size", chatId: chat.id, botId: bot.id, status: "Working", steps: [] };
  // Each measure is taken on the body the gateway really sends (Gateway.claudeRequest → requestToolSchema).
  const measure = (toolLoading) => {
    ws.state.settings.toolLoading = toolLoading;
    const prep = ws.prepareTurnTools(bot, chat, run, null, { provider: { id: "botkins" }, model: CLAUDE, claudeSessionKey: "s-size-" + toolLoading });
    const registry = new ClaudeDeferralRegistry();
    registry.setPolicy("s", {
      enabled: prep.mode === "claude-gateway",
      alwaysTools: [...prep.alwaysTools.map((tool) => tool.name), "tool_search"],
      deferredTools: prep.mode === "claude-gateway" ? prep.deferredTools.map((tool) => tool.name) : [],
      disabledTools: [],
    });
    const sent = registry.prepareRequest("s", { model: CLAUDE.model, tools: prep.exposed.map(asAnthropic) }).body;
    return { mode: prep.mode, ...requestToolSchema(sent.tools) };
  };
  const always = measure("always");
  const auto = measure("auto");
  assert.equal(always.mode, "all");
  assert.equal(auto.mode, "claude-gateway");
  assert.ok(auto.tools < always.tools, `${auto.tools} < ${always.tools}`);
  assert.ok(auto.tokens < always.tokens, `${auto.tokens} < ${always.tokens}`);
  assert.equal(always.tokens, Math.round(always.chars / 4));
});

test("a tool that sorts first, joining mid-session, is appended after the tools already sent (registry and session list)", async () => {
  const registry = new ClaudeDeferralRegistry();
  const t = (name) => ({ name, description: name, input_schema: { type: "object" } });
  registry.setPolicy("s-order", { enabled: true, alwaysTools: ["tool_search"], deferredTools: ["z_tool"], disabledTools: [] });
  const first = registry.prepareRequest("s-order", { tools: [t("z_tool"), t("tool_search")] });
  assert.deepEqual(first.body.tools.map((tool) => tool.name), ["tool_search", "z_tool"]);
  registry.setPolicy("s-order", { enabled: true, alwaysTools: ["tool_search"], deferredTools: ["z_tool", "a_late"], disabledTools: [] });
  const second = registry.prepareRequest("s-order", { tools: [t("a_late"), t("z_tool"), t("tool_search")] });
  assert.deepEqual(second.body.tools.map((tool) => tool.name), ["tool_search", "z_tool", "a_late"]);
  assert.equal(JSON.stringify(second.body.tools.slice(0, 2)), JSON.stringify(first.body.tools));

  // The session's own list (session-prompts.mjs stableTools) keeps the same rule.
  const { stableTools } = await import("../desktop/session-prompts.mjs");
  const known = [];
  const tool = (name) => ({ name, description: name, parameters: { type: "object" }, handler: async () => name });
  const a = stableTools(known, [tool("z_tool"), tool("tool_search")], (name) => name);
  assert.deepEqual(a.tools.map((x) => x.name), ["tool_search", "z_tool"], "a first list is in order of name");
  const b = stableTools(known, [tool("a_late"), tool("z_tool"), tool("tool_search")], (name) => name);
  assert.deepEqual(b.tools.map((x) => x.name), ["tool_search", "z_tool", "a_late"]);
});

test("the size is sampled once, from the first assembled request: the host hook, the IPC check and the workspace", (t) => {
  // requestToolSchema skips defer_loading entries and works on any provider's shape.
  assert.deepEqual(requestToolSchema(undefined), null);
  const sized = requestToolSchema([{ name: "a", input_schema: {} }, { name: "b", input_schema: {}, defer_loading: true }]);
  assert.equal(sized.tools, 1);
  assert.equal(sized.chars, JSON.stringify({ name: "a", input_schema: {} }).length);
  assert.deepEqual(payloadTools({ tools: [{ functionDeclarations: [{ name: "g" }] }] }), [{ name: "g" }]);
  assert.equal(payloadTools({ messages: [] }), null);

  // The Botkins host: the first before_provider_request of a turn carries the payload's measure; later ones don't.
  const handlers = {};
  const emitted = [];
  const session = { turn: {}, emit: (type, data) => emitted.push([type, data]) };
  timingHooks({ on: (name, fn) => (handlers[name] = fn) }, session);
  const payload = { tools: [{ type: "function", name: "bash", parameters: {} }, { type: "function", name: "read", parameters: {} }] };
  handlers.before_provider_request({ payload });
  handlers.before_provider_request({ payload: { tools: [] } });
  const sizes = emitted.filter(([, data]) => data.toolSchema).map(([, data]) => data.toolSchema);
  assert.deepEqual(sizes, [requestToolSchema(payload.tools)], "one measure per turn, from the first request");
  // A request with no tool list sends none (unavailable, not 0).
  const none = [];
  const h2 = {};
  timingHooks({ on: (name, fn) => (h2[name] = fn) }, { turn: {}, emit: (type, data) => none.push(data) });
  h2.before_provider_request({ payload: { messages: [] } });
  assert.ok(!none.some((data) => data.toolSchema));

  // The IPC check takes exactly the three counts.
  const ok = (data) => PROTOCOL.event.check({ id: "s", lease: "l", name: "turn.timing", data });
  assert.equal(ok({ phases: {}, toolSchema: sizes[0] }), true);
  assert.equal(ok({ phases: { request: 1 } }), true, "a timing without a measure still passes");
  assert.equal(ok({ phases: {}, toolSchema: { ...sizes[0], extra: "x" } }), false);
  assert.equal(ok({ phases: {}, toolSchema: { tools: -1, chars: 0, tokens: 0 } }), false);

  // The workspace keeps only the first measure, and a turn with none has none.
  const ws = makeWorkspace(t);
  const run = { id: "r-measure", toolLoading: "deferred" };
  const task = {};
  const noTools = {}, otherTask = {};
  ws.recordToolSchema(noTools, otherTask, null);
  ws.recordToolSchema(noTools, otherTask, { tools: 1, chars: 80, tokens: 20 });
  assert.equal(noTools.toolSchema, undefined, "a later measured request cannot replace a tool-less first dispatch");
  ws.recordToolSchema(run, task, undefined);
  assert.equal(task.toolSchemaRecorded, undefined, "a timing-only event is not a dispatch");
  ws.recordToolSchema(run, task, { tools: 3, chars: 400, tokens: 100 });
  ws.recordToolSchema(run, task, null);
  ws.recordToolSchema(run, task, { tools: 9, chars: 4000, tokens: 1000 });
  assert.deepEqual(run.toolSchema, { tools: 3, chars: 400, tokens: 100, loading: "deferred" });
});

test("the timing span carries the first request's prompt tokens apart from the whole turn's input, and null when unrecorded", async (t) => {
  const ws = makeWorkspace(t);
  const bot = ws.state.bots[0];
  const chat = ws.chat(ws.createChat(bot.id));
  const { turnClock } = await import("../desktop/turn-timing.mjs");
  const { readFileSync, readdirSync } = await import("node:fs");
  const line = (run) => {
    const task = { clock: turnClock() };
    task.clock.mark("opened");
    ws.recordTiming(chat, bot, run, task);
    const file = readdirSync(join(ws.dir, "spans")).find((name) => name.startsWith("turn-timing-"));
    return JSON.parse(readFileSync(join(ws.dir, "spans", file), "utf8").trim().split("\n").at(-1));
  };
  const measured = line({
    id: "r-span",
    model: { harness: "botkins", model: "opus" },
    toolSchema: { tools: 20, chars: 32_000, tokens: 8000 },
    usage: { input: 9000, cacheRead: 120_000, cacheWrite: 3000, requests: [{ input: 345, cacheRead: 14_531, cacheWrite: 18_536 }, { input: 8655, cacheRead: 105_469, cacheWrite: 0 }] },
  });
  assert.equal(measured.firstPromptTokens, 345 + 14_531 + 18_536);
  assert.equal(measured.input, 9000, "the whole turn's input stays as it was");
  assert.equal(measured.toolSchemaTokens, 8000);
  const unmeasured = line({ id: "r-span-2", model: { harness: "pi", model: "opus" }, usage: { input: 10 } });
  assert.equal(unmeasured.firstPromptTokens, null);
  assert.equal(unmeasured.toolSchemaTokens, null);
});
