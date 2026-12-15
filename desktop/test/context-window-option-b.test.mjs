// Targeted tests for Option B Chat Context window:
// - Non-overlapping 4-way context breakdown across Botkins, Botkins legacy, Copilot, and other harnesses
// - Proportional clamping to currentTokens and zero double-counting between Tools/Subagents/System
// - TTFT capture and Link serialization (`parts.mjs`)
// - Shared pure math (`desktop/src/shared/contextBudget.ts`)
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  SCHEMA_CHARS_PER_TOKEN,
  enrichUsageBreakdown,
  isSubagentToolName,
  requestContextBreakdown,
  requestToolSchema,
  resolveContextBreakdown,
  splitSubagentsPromptSection,
} from "../desktop/tool-schema-size.mjs";
import { timingHooks } from "../desktop/providers/botkins/capabilities/timing.capability.mjs";
import { usageEvents } from "../desktop/providers/botkins/capabilities/usage.capability.mjs";
import { ClaudeDeferralRegistry, adjustContextToolTokens } from "../desktop/harness/claude-defer.mjs";
import { recordCanvas } from "../desktop/canvas.mjs";
import { baseParts } from "../desktop/link/parts.mjs";
import { OpenCodeSession } from "../desktop/providers/opencode/index.mjs";

const {
  chatTtft,
  contextBudget,
  formatContextTokens,
  formatTtft,
  ttftPointText,
} = await import("../src/shared/contextBudget.ts");

const SAMPLE_PROMPT = [
  "You are Glory, a helpful coding partner.",
  "",
  "## Subagents",
  "subagent_run hands a focused task to an isolated worker (tasks runs up to 32 in parallel; async: true runs in background for subagent_status, subagent_wait and subagent_stop).",
  "",
  "## Wiki and past chats",
  "The team keeps a shared wiki for lasting team knowledge.",
].join("\n");

const makeTool = (name, desc = "tool description") => ({
  name,
  description: desc,
  input_schema: { type: "object", properties: { value: { type: "string" } } },
});

test("requestContextBreakdown splits System, Tools, and Subagents with zero double-counting", () => {
  const activeTools = [
    makeTool("read", "Read a file from disk"),
    makeTool("bash", "Execute shell command"),
    makeTool("botkins_subagent_run", "Run one or more isolated subagents"),
    makeTool("botkins_subagent_status", "Check subagent status"),
    makeTool("mcp__botkins__subagent_wait", "Wait for subagents"),
    makeTool("subagent_stop", "Stop a subagent"),
  ];
  const deferredTool = { ...makeTool("routine_create", "Create routine " + "x".repeat(800)), defer_loading: true };
  const payload = {
    system: [{ type: "text", text: SAMPLE_PROMPT }],
    tools: [...activeTools, deferredTool],
    messages: [
      { role: "user", content: "hi" },
      { role: "assistant", content: "hello" },
    ],
  };

  const breakdown = requestContextBreakdown(payload);
  assert.ok(breakdown);
  assert.equal(breakdown.toolCount, 2, "only non-deferred non-subagent tools count in toolCount");
  assert.equal(breakdown.subagentCount, undefined, "no registered custom agents -> subagentCount omitted");
  assert.equal(breakdown.messagesLength, 2);

  // Verify zero double-counting across prompt + active non-deferred tool schemas.
  const { subagentSection, hasSubagentsSection } = splitSubagentsPromptSection(SAMPLE_PROMPT);
  assert.equal(hasSubagentsSection, true);
  assert.equal(subagentSection.includes("## Wiki"), false);
  const allSchema = requestToolSchema(payload.tools);
  assert.equal(allSchema.tools, 6, "deferred tool excluded from active schemas");
  const expectedTotalTokens = Math.round((SAMPLE_PROMPT.length + allSchema.chars) / SCHEMA_CHARS_PER_TOKEN);
  const sumParts = breakdown.system + breakdown.tools + breakdown.subagents;
  // Individual bucket rounding can differ from combined rounding by at most 1 token.
  assert.ok(Math.abs(sumParts - expectedTotalTokens) <= 1, `sum=${sumParts}, expected=${expectedTotalTokens}`);

  // Registered custom agents count into subagents tokens and subagentCount.
  const withAgents = requestContextBreakdown({
    ...payload,
    customAgents: [
      { name: "researcher", instructions: "Research deeply " + "r".repeat(200) },
      { name: "reviewer", instructions: "Review diffs " + "d".repeat(200) },
    ],
  });
  assert.equal(withAgents.subagentCount, 2);
  assert.ok(withAgents.subagents > breakdown.subagents);
  assert.equal(withAgents.tools, breakdown.tools);
  assert.equal(withAgents.system, breakdown.system);
});

test("requestContextBreakdown handles OpenAI chat, OpenAI responses, and Google Gemini payloads", () => {
  const openaiChat = requestContextBreakdown({
    messages: [
      { role: "developer", content: SAMPLE_PROMPT },
      { role: "user", content: "hello" },
    ],
    tools: [
      { type: "function", function: { name: "read", description: "Read", parameters: {} } },
      { type: "function", function: { name: "botkins_subagent_run", description: "Run", parameters: {} } },
    ],
  });
  assert.equal(openaiChat.toolCount, 1);
  assert.equal(openaiChat.messagesLength, 1);
  assert.ok(openaiChat.system > 0 && openaiChat.tools > 0 && openaiChat.subagents > 0);

  const google = requestContextBreakdown({
    systemInstruction: { parts: [{ text: SAMPLE_PROMPT }] },
    tools: [{ functionDeclarations: [makeTool("search"), makeTool("subagent_wait")] }],
    contents: [{ role: "user", parts: [{ text: "hi" }] }],
  });
  assert.equal(google.toolCount, 1);
  assert.equal(google.messagesLength, 1);
  assert.ok(google.system > 0 && google.tools > 0 && google.subagents > 0);
  assert.equal(isSubagentToolName("botkins_subagent_run"), true);
  assert.equal(isSubagentToolName("read"), false);
});

test("resolveContextBreakdown clamps overhead proportionally so 4 buckets always sum to currentTokens", () => {
  const normal = resolveContextBreakdown({ currentTokens: 1000, system: 200, tools: 150, subagents: 50, toolCount: 5 });
  assert.deepEqual(normal, { system: 200, tools: 150, subagents: 50, conversation: 600, toolCount: 5 });

  // Overhead exceeds currentTokens with odd remainders: largest-remainder preserves exact sum.
  const clamped = resolveContextBreakdown({ currentTokens: 100, system: 100, tools: 100, subagents: 100 });
  assert.equal(clamped.conversation, 0);
  assert.equal(clamped.system + clamped.tools + clamped.subagents + clamped.conversation, 100);
  assert.deepEqual([clamped.system, clamped.tools, clamped.subagents].sort((a, b) => a - b), [33, 33, 34]);

  const zero = resolveContextBreakdown({ currentTokens: 0, system: 50, tools: 40, subagents: 10 });
  assert.deepEqual(zero, { system: 0, tools: 0, subagents: 0, conversation: 0 });
});

test("Botkins legacy harness timingHooks + usageEvents emit 4-part session.usage_info", () => {
  const handlers = new Map();
  const emitted = [];
  const session = {
    turn: { firstTokenMs: 620 },
    model: { model: "claude-opus-5-5" },
    agentSession: { model: { contextWindow: 200_000 } },
    emit: (type, data) => emitted.push({ type, data }),
  };
  timingHooks({ on: (name, fn) => handlers.set(name, fn) }, session);

  handlers.get("before_provider_request")({
    payload: {
      system: SAMPLE_PROMPT,
      tools: [
        makeTool("read", "Read files"),
        makeTool("edit", "Edit files"),
        makeTool("subagent_run", "Run a subagent"),
        { ...makeTool("deferred_tool", "Deferred " + "d".repeat(600)), defer_loading: true },
      ],
      messages: [{ role: "user", content: "check this" }],
    },
  });

  const events = usageEvents({ input: 5000, output: 300, cacheRead: 1000, cacheWrite: 200 }, session);
  const usageInfo = events.find((e) => e.type === "session.usage_info")?.data;
  assert.ok(usageInfo);
  assert.equal(usageInfo.currentTokens, 6500);
  assert.equal(usageInfo.tokenLimit, 200_000);
  assert.equal(usageInfo.toolCount, 2);
  assert.equal(usageInfo.messagesLength, 1);
  assert.ok(usageInfo.systemTokens > 0 && usageInfo.toolDefinitionsTokens > 0 && usageInfo.subagentDefinitionsTokens > 0);
  assert.equal(
    usageInfo.systemTokens + usageInfo.toolDefinitionsTokens + usageInfo.subagentDefinitionsTokens + usageInfo.conversationTokens,
    usageInfo.currentTokens,
  );
});

test("Botkins harness reportContext emits 4-way split and ClaudeDeferralRegistry updates post-deferral breakdown", () => {
  const emitted = [];
  const session = Object.create(OpenCodeSession.prototype);
  session.turn = {};
  session.lastContextBreakdown = requestContextBreakdown({
    system: SAMPLE_PROMPT,
    tools: [makeTool("read", "Read"), makeTool("botkins_subagent_run", "Run subagent")],
    messages: [{ role: "user", content: "hi" }],
  });
  session.contextLimit = () => 1_000_000;
  session.emit = (type, data) => emitted.push({ type, data });

  session.reportContext({ input: 4000, output: 500, cache: { read: 500, write: 0 } });
  const info = emitted.find((e) => e.type === "session.usage_info")?.data;
  assert.ok(info);
  assert.equal(info.currentTokens, 5000);
  assert.equal(info.toolCount, 1);
  assert.equal(
    info.systemTokens + info.toolDefinitionsTokens + info.subagentDefinitionsTokens + info.conversationTokens,
    5000,
  );

  // When Claude deferral is active on either built-in harness, adjustContextToolTokens updates active tools
  // without altering Anthropic's already-real currentTokens.
  const registry = new ClaudeDeferralRegistry({ enabled: true, minTools: 2 });
  const prepared = registry.prepareRequest("next-s1", {
    system: SAMPLE_PROMPT,
    tools: [
      makeTool("tool_search", "Search tools"),
      makeTool("read", "Read files"),
      makeTool("botkins_subagent_run", "Run subagents"),
      makeTool("Home_Assistant-turn_on", "Turn on " + "z".repeat(1200)),
      makeTool("routine_create", "Create routine " + "w".repeat(1200)),
    ],
    messages: [{ role: "user", content: "hi" }],
  });
  assert.equal(prepared.active, true);
  assert.ok(prepared.toolUsage.breakdown);
  const adjusted = adjustContextToolTokens(info, prepared.toolUsage, { currentIsPostDeferral: true });
  assert.equal(adjusted.currentTokens, info.currentTokens, "real post-deferral currentTokens stays unchanged");
  assert.equal(
    adjusted.systemTokens + adjusted.toolDefinitionsTokens + adjusted.subagentDefinitionsTokens + adjusted.conversationTokens,
    info.currentTokens,
  );
  assert.equal(adjusted.toolCount, prepared.toolUsage.breakdown.toolCount);
});

test("Copilot-enriched 4-way session.usage_info + Claude deferral shrinks currentTokens by omitted tools without inflating conversationTokens", () => {
  const estimate = requestContextBreakdown({
    system: SAMPLE_PROMPT,
    tools: [makeTool("read", "Read"), makeTool("subagent_run", "Run")],
  });
  const copilotPreDeferral = enrichUsageBreakdown(
    {
      currentTokens: 70_000,
      tokenLimit: 1_000_000,
      systemTokens: 16_200,
      toolDefinitionsTokens: 53_500,
      conversationTokens: 300,
    },
    estimate,
  );
  assert.ok(copilotPreDeferral.subagentDefinitionsTokens > 0);
  assert.equal(copilotPreDeferral.conversationTokens, 300);

  const registry = new ClaudeDeferralRegistry({ enabled: true, minTools: 2 });
  const prepared = registry.prepareRequest("copilot-s1", {
    system: SAMPLE_PROMPT,
    tools: [
      makeTool("tool_search", "Search tools"),
      makeTool("read", "Read files"),
      makeTool("subagent_run", "Run subagents"),
      makeTool("Home_Assistant-turn_on", "Turn on " + "z".repeat(1200)),
      makeTool("routine_create", "Create routine " + "w".repeat(1200)),
    ],
    customAgents: [
      { name: "researcher", instructions: "Research deeply" },
      { name: "reviewer", instructions: "Review diffs" },
    ],
    messages: [{ role: "user", content: "hi" }],
  });
  assert.equal(prepared.active, true);
  assert.ok(prepared.toolUsage.ratio < 1);
  assert.ok(prepared.toolUsage.breakdown);
  assert.equal(prepared.toolUsage.breakdown.subagentCount, 2);

  // Default currentIsPostDeferral=false (Copilot): shrink toolDefinitionsTokens & currentTokens by omitted.
  const adjusted = adjustContextToolTokens(copilotPreDeferral, prepared.toolUsage);
  const expectedTools = Math.round(copilotPreDeferral.toolDefinitionsTokens * prepared.toolUsage.ratio);
  const omitted = copilotPreDeferral.toolDefinitionsTokens - expectedTools;
  assert.ok(omitted > 0);
  assert.equal(adjusted.toolDefinitionsTokens, expectedTools);
  assert.equal(adjusted.currentTokens, copilotPreDeferral.currentTokens - omitted);
  assert.equal(adjusted.systemTokens, copilotPreDeferral.systemTokens);
  assert.equal(adjusted.subagentDefinitionsTokens, copilotPreDeferral.subagentDefinitionsTokens);
  assert.equal(adjusted.conversationTokens, 300, "omitted tools must not be dumped into conversationTokens");
  assert.equal(adjusted.toolCount, prepared.toolUsage.breakdown.toolCount);
  assert.equal(adjusted.subagentCount, 2);
  assert.equal(
    adjusted.systemTokens + adjusted.toolDefinitionsTokens + adjusted.subagentDefinitionsTokens + adjusted.conversationTokens,
    adjusted.currentTokens,
  );
});

test("enrichUsageBreakdown carves subagents from provider-reported system/tools without double-counting", () => {
  const estimate = requestContextBreakdown({
    system: SAMPLE_PROMPT,
    tools: [makeTool("read", "Read"), makeTool("subagent_run", "Run")],
  });
  const providerData = {
    currentTokens: 10_000,
    tokenLimit: 200_000,
    systemTokens: 1_500,
    toolDefinitionsTokens: 2_000,
    conversationTokens: 6_500,
  };
  const enriched = enrichUsageBreakdown(providerData, estimate);
  assert.equal(enriched.systemTokens, 1_500 - estimate.subagentPrompt);
  assert.equal(enriched.toolDefinitionsTokens, 2_000 - estimate.subagentTools);
  assert.equal(enriched.subagentDefinitionsTokens, estimate.subagentPrompt + estimate.subagentTools);
  assert.equal(
    enriched.systemTokens + enriched.toolDefinitionsTokens + enriched.subagentDefinitionsTokens + enriched.conversationTokens,
    10_000,
  );
});

test("recordCanvas persists new context fields + assistant.usage firstTokenMs and Link parts serializes them", () => {
  const chat = { id: "c1", botId: "b1", title: "Demo", time: 1000, messages: [] };
  const run = { id: "r1", chatId: "c1", title: "Hi", time: 1000, status: "Completed", detail: "", steps: [] };
  const task = {};

  assert.equal(
    recordCanvas(run, chat, task, {
      type: "session.usage_info",
      data: {
        currentTokens: 274_100,
        tokenLimit: 983_000,
        systemTokens: 19_200,
        toolDefinitionsTokens: 16_800,
        subagentDefinitionsTokens: 6_700,
        conversationTokens: 231_400,
        toolCount: 29,
        subagentCount: 4,
        messagesLength: 38,
      },
    }),
    true,
  );
  assert.equal(chat.context.subagents, 6_700);
  assert.equal(chat.context.toolCount, 29);
  assert.equal(chat.context.subagentCount, 4);

  assert.equal(
    recordCanvas(run, chat, task, {
      type: "assistant.usage",
      data: { inputTokens: 100, outputTokens: 20, firstTokenMs: 1420.6 },
    }),
    true,
  );
  assert.equal(run.firstTokenMs, 1421);

  // Link parts.mjs serializes both chat.context breakdown fields and run.firstTokenMs.
  const state = {
    bots: [{ id: "b1", name: "Alfie" }],
    chats: [chat],
    runs: [run, { id: "r0", chatId: "c1", title: "Zero", time: 900, status: "Completed", firstTokenMs: 0 }, { id: "rbad", chatId: "c1", title: "Bad", time: 800, status: "Completed", firstTokenMs: -5 }],
    panels: [],
    board: [],
    tasks: [],
    projects: [],
    mcp: [],
    settings: {},
    streams: {},
    intents: {},
    thinking: {},
    queued: {},
    speakers: {},
    requests: [],
  };
  const parts = baseParts(state, { id: "host-1", name: "Mac" });
  const linkChat = parts.chats.find((c) => c.id === "c1");
  assert.equal(linkChat.context.subagents, 6_700);
  assert.equal(linkChat.context.toolCount, 29);
  assert.equal(linkChat.context.subagentCount, 4);

  const byId = new Map(parts.runs.map((r) => [r.id, r]));
  assert.equal(byId.get("r1").firstTokenMs, 1421);
  assert.equal(byId.get("r0").firstTokenMs, 0);
  assert.equal("firstTokenMs" in byId.get("rbad"), false);
});

test("shared contextBudget & chatTtft compute 4-part budget, fallbacks, and TTFT avg/p50/latest/sparkline", () => {
  const b = contextBudget({
    current: 274_100,
    limit: 983_000,
    system: 19_200,
    tools: 16_800,
    subagents: 6_700,
    conversation: 231_400,
    messages: 38,
    toolCount: 29,
    subagentCount: 4,
  });
  assert.equal(b.percent, 28);
  assert.equal(b.free, 708_900);
  assert.equal(b.hasBreakdown, true);
  assert.deepEqual(b.segments.map((s) => s.key), ["system", "tools", "subagents", "conversation"]);
  assert.deepEqual(b.rows.map((r) => [r.key, r.tone, r.subcount]), [
    ["conversation", "accent", "38 msgs"],
    ["system", "info", undefined],
    ["tools", "warning", "29 tools"],
    ["subagents", "success", "4 agents"],
  ]);
  assert.equal(b.rows.reduce((sum, r) => sum + r.tokens, 0), 274_100);

  // Legacy 3-part host without subagents falls back cleanly without inventing Subagent definitions.
  const legacy = contextBudget({ current: 84_000, limit: 200_000, system: 12_000, tools: 30_000, conversation: 40_000 });
  assert.equal(legacy.hasBreakdown, true);
  assert.deepEqual(legacy.rows.map((r) => r.key), ["conversation", "system", "tools", "other"]);

  // Bare host without breakdown falls back to single bar.
  const bare = contextBudget({ current: 10_000, limit: 100_000 });
  assert.equal(bare.hasBreakdown, false);
  assert.deepEqual(bare.rows, []);

  // TTFT: empty, odd, even, and sparkline order (oldest -> newest with latest flag).
  assert.deepEqual(chatTtft([]), { count: 0, avgMs: null, p50Ms: null, latestMs: null, maxMs: 0, avgShare: 0, points: [] });

  const odd = chatTtft([
    { id: "t3", time: 300, firstTokenMs: 1200 },
    { id: "t1", time: 100, firstTokenMs: 3000 },
    { id: "t2", time: 200, firstTokenMs: 1400 },
    { id: "t-missing", time: 250 },
  ]);
  assert.equal(odd.count, 3);
  assert.equal(odd.avgMs, 1867);
  assert.equal(odd.p50Ms, 1400);
  assert.equal(odd.latestMs, 1200);
  assert.deepEqual(odd.points.map((p) => [p.id, p.turnNumber, p.latest]), [
    ["t1", 1, false],
    ["t2", 2, false],
    ["t3", 3, true],
  ]);
  assert.equal(ttftPointText(odd.points[2]), "Turn 3 (latest): 1.2s");

  const even = chatTtft([
    { id: "a", time: 1, firstTokenMs: 1000 },
    { id: "b", time: 2, firstTokenMs: 2000 },
    { id: "c", time: 3, firstTokenMs: 3000 },
    { id: "d", time: 4, firstTokenMs: 6000 },
  ]);
  assert.equal(even.avgMs, 3000);
  assert.equal(even.p50Ms, 2500);
  assert.equal(even.latestMs, 6000);

  assert.deepEqual(
    [formatContextTokens(950), formatContextTokens(6_700), formatContextTokens(274_100), formatContextTokens(983_000), formatContextTokens(1_000_000)],
    ["950", "6.7k", "274.1k", "983k", "1M"],
  );
  assert.deepEqual(
    [formatTtft(null), formatTtft(420), formatTtft(1800), formatTtft(12_000), formatTtft(72_000)],
    ["–", "420ms", "1.8s", "12s", "1m 12s"],
  );
});
