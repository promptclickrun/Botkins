import test from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { ToolBridge } from "../desktop/providers/toolbridge.mjs";

import {
  ClaudeDeferralRegistry,
  adjustContextToolTokens,
  collectLoadedDeferredTools,
  extractToolReferences,
  inferToolFamily,
  isSearchToolName,
  isServerTool,
  unwrapBotkinsToolName,
} from "../desktop/harness/claude-defer.mjs";
import {
  collectToolReferenceResults,
  extraBody,
  frames,
  listedTools,
  serverToolsOf,
  toolNames,
} from "../desktop/harness/claude.mjs";
import {
  restoreToolReferences,
  transformMessagesBody,
} from "../desktop/harness/claude-relay.mjs";
import { Gateway } from "../desktop/harness/gateway.mjs";
import { Harness } from "../desktop/harness/index.mjs";
import {
  createClaudeGatewaySearchTool,
  formatDeferredPromptLine,
  resolveDeferralMode,
} from "../desktop/tool-defer.mjs";
import { Workspace } from "./starter.mjs";

const MARK = { type: "ephemeral" };

const makeTool = (name, description = `Run ${name}`, extra = {}) => ({
  name,
  description,
  input_schema: { type: "object", properties: { arg: { type: "string" } } },
  ...extra,
});

const wire = (obj) => Buffer.from(JSON.stringify(obj), "utf8");

const fakeClient = {
  start: async () => {},
  stop: async () => {},
  listModels: async () => [],
  createSession: async () => ({
    sendAndWait: async () => ({}),
    destroy: async () => {},
    on: () => () => {},
  }),
};

function makeWorkspace(t) {
  const dir = mkdtempSync(join(tmpdir(), "botkins-claude-defer-"));
  const ws = new Workspace(dir, () => fakeClient, () => {});
  t.after(() => {
    try { ws.sqlite?.close?.(); } catch {}
    rmSync(dir, { recursive: true, force: true });
  });
  return ws;
}

test("name normalization, family inference, and tool_reference extraction handle Copilot, Pi, and OMP formats", () => {
  assert.equal(unwrapBotkinsToolName("memory_read"), "memory_read");
  assert.equal(unwrapBotkinsToolName("mcp__botkins__memory_read"), "memory_read");
  assert.equal(unwrapBotkinsToolName("mcp__botkins_memory_read"), "memory_read");
  assert.equal(unwrapBotkinsToolName("botkins-tool_search"), "tool_search");
  assert.equal(unwrapBotkinsToolName("Home_Assistant-turn_on"), "Home_Assistant-turn_on");

  assert.equal(isSearchToolName("tool_search"), true);
  assert.equal(isSearchToolName("mcp__botkins__tool_search"), true);
  assert.equal(isSearchToolName("botkins-tool_search"), true);
  assert.equal(isSearchToolName("bash"), false);

  assert.equal(isServerTool({ type: "tool_search_tool_bm25_20251119", name: "tool_search_tool_bm25" }), true);
  assert.equal(isServerTool(makeTool("bash")), false);

  assert.equal(inferToolFamily("Home_Assistant-turn_on"), "mcp:home_assistant");
  assert.equal(inferToolFamily("composio__GMAIL_SEARCH"), "composio");
  assert.equal(inferToolFamily("phone_calendar_events"), "phone");
  assert.equal(inferToolFamily("node_exec"), "teamwork");
  assert.equal(inferToolFamily("browser_snapshot"), "browser");
  assert.equal(inferToolFamily("simulator_open"), "simulators");
  assert.equal(inferToolFamily("workflow_create"), "workflows");
  assert.equal(inferToolFamily("routine_list"), "routines");

  assert.deepEqual(
    extractToolReferences(JSON.stringify({ tool_references: ["Home_Assistant-turn_on", "routine_list", "Home_Assistant-turn_on"] })),
    ["Home_Assistant-turn_on", "routine_list"],
  );
  assert.deepEqual(
    extractToolReferences([{ type: "text", text: JSON.stringify({ matches: [{ name: "phone_location" }] }) }]),
    ["phone_location"],
  );
  assert.deepEqual(extractToolReferences("not json"), []);
});

test("ClaudeDeferralRegistry passes bare requests through untouched when deferral is inactive", () => {
  const registry = new ClaudeDeferralRegistry();
  const body = {
    model: "claude-sonnet-4-6",
    tools: [makeTool("zeta"), makeTool("alpha")],
    messages: [{ role: "user", content: "hi" }],
  };
  const out = registry.prepareRequest("s-bare", body);
  assert.equal(out.active, false);
  assert.strictEqual(out.body, body);
  assert.deepEqual(out.body.tools.map((t) => t.name), ["zeta", "alpha"]);
  assert.equal(out.body.tools[0].defer_loading, undefined);
});

test("ClaudeDeferralRegistry classifies core vs deferred tools, sorts canonically, and stays byte-identical under shuffling", () => {
  const registry = new ClaudeDeferralRegistry();
  const tools = [
    makeTool("Home_Assistant-turn_on", "Turn on a Home Assistant light"),
    makeTool("composio__GMAIL_LIST", "List Gmail threads"),
    makeTool("workflow_create", "Create a workflow"),
    makeTool("phone_location", "Read phone location"),
    makeTool("node_exec", "Run a command on a node host"),
    makeTool("browser_snapshot", "Read a browser tab"),
    makeTool("bash", "Run shell command"),
    makeTool("view", "Read a file"),
    makeTool("memory_read", "Read memory"),
    makeTool("render_card", "Render an inline card"),
    makeTool("tool_search", "Search on-demand tools"),
  ];

  const first = registry.prepareRequest("s-canon", { model: "claude-sonnet-4-6", tools });
  const shuffled = [...tools].reverse();
  const second = registry.prepareRequest("s-canon", { model: "claude-sonnet-4-6", tools: shuffled });

  assert.equal(first.active, true);
  assert.equal(JSON.stringify(first.body.tools), JSON.stringify(second.body.tools), "shuffled inputs must produce byte-identical tools");

  const byName = new Map(first.body.tools.map((t) => [t.name, t]));
  for (const core of ["bash", "view", "memory_read", "render_card", "tool_search"]) {
    assert.equal(byName.get(core)?.defer_loading, undefined, `${core} must be always-loaded`);
  }
  for (const deferred of [
    "Home_Assistant-turn_on",
    "composio__GMAIL_LIST",
    "workflow_create",
    "phone_location",
    "node_exec",
    "browser_snapshot",
  ]) {
    assert.equal(byName.get(deferred)?.defer_loading, true, `${deferred} must be deferred`);
  }

  // Canonical UTF-16 order
  const names = first.body.tools.map((t) => t.name);
  assert.deepEqual(names, [...names].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0)));
});

test("mid-chat tool disable/enable uses stable superset: 0 busts for any toggle, strict search filtering", () => {
  const registry = new ClaudeDeferralRegistry();
  const baseTools = [
    makeTool("bash", "Run bash"),
    makeTool("memory_read", "Read memory"),
    makeTool("tool_search", "Search tools"),
    makeTool("Home_Assistant-turn_on", "Turn on lights in Home Assistant"),
    makeTool("routine_list", "List routines"),
  ];

  // Turn 1: initial policy
  registry.setPolicy("s-toggle", {
    enabled: true,
    alwaysTools: ["bash", "memory_read", "tool_search"],
    deferredTools: ["Home_Assistant-turn_on", "routine_list"],
    disabledTools: [],
  });
  const call1 = registry.prepareRequest("s-toggle", { tools: baseTools });
  assert.equal(registry.search("s-toggle", { query: "routine" }).tool_references.includes("routine_list"), true);
  assert.equal(registry.search("s-toggle", { query: "lights" }).tool_references.includes("Home_Assistant-turn_on"), true);

  // Turn 2: disable deferred Botkins tool `routine_list` AND remove MCP server tool `Home_Assistant-turn_on`
  registry.setPolicy("s-toggle", {
    enabled: true,
    alwaysTools: ["bash", "memory_read", "tool_search"],
    deferredTools: [],
    disabledTools: ["routine_list"],
  });
  const call2 = registry.prepareRequest("s-toggle", {
    tools: [
      makeTool("bash", "Run bash"),
      makeTool("memory_read", "Read memory"),
      makeTool("tool_search", "Search tools"),
      // routine_list stays as stableTools stub in incoming list; Home_Assistant-turn_on dropped completely
      makeTool("routine_list", "List routines"),
    ],
  });
  assert.equal(
    JSON.stringify(call2.body.tools),
    JSON.stringify(call1.body.tools),
    "disabling deferred tools or dropping MCP tools must keep out.tools byte-identical (0 cache bust)",
  );
  assert.deepEqual(registry.search("s-toggle", { query: "routine" }).tool_references, []);
  assert.deepEqual(registry.search("s-toggle", { query: "lights" }).tool_references, []);

  // Turn 3: re-enable `routine_list` and `Home_Assistant-turn_on`
  registry.setPolicy("s-toggle", {
    enabled: true,
    alwaysTools: ["bash", "memory_read", "tool_search"],
    deferredTools: ["Home_Assistant-turn_on", "routine_list"],
    disabledTools: [],
  });
  const call3 = registry.prepareRequest("s-toggle", { tools: baseTools });
  assert.equal(
    JSON.stringify(call3.body.tools),
    JSON.stringify(call1.body.tools),
    "re-enabling deferred tools must remain byte-identical (0 cache bust)",
  );
  assert.equal(registry.search("s-toggle", { query: "routine" }).tool_references.includes("routine_list"), true);
  assert.equal(registry.search("s-toggle", { query: "lights" }).tool_references.includes("Home_Assistant-turn_on"), true);

  // Turn 4: enable a brand-new deferred tool mid-chat
  const newTool = makeTool("phone_health_summary", "Read Apple Health summary");
  registry.setPolicy("s-toggle", {
    enabled: true,
    alwaysTools: ["bash", "memory_read", "tool_search"],
    deferredTools: ["Home_Assistant-turn_on", "routine_list", "phone_health_summary"],
    disabledTools: [],
  });
  const call4 = registry.prepareRequest("s-toggle", { tools: [...baseTools, newTool] });
  const call4Repeat = registry.prepareRequest("s-toggle", { tools: [newTool, ...baseTools] });
  assert.equal(JSON.stringify(call4.body.tools), JSON.stringify(call4Repeat.body.tools), "canonical order stays stable after new tool added");
  assert.equal(call4.body.tools.find((t) => t.name === "phone_health_summary")?.defer_loading, true);
  assert.equal(registry.search("s-toggle", { query: "health" }).tool_references.includes("phone_health_summary"), true);

  // Turn 5: disable an always-loaded tool (`memory_read`), as a routine's turn lacks one: it keeps
  // the way it was sent, so the tools array is byte-identical (0 cache bust), and it can't be found.
  registry.setPolicy("s-toggle", {
    enabled: true,
    alwaysTools: ["bash", "tool_search"],
    deferredTools: ["Home_Assistant-turn_on", "routine_list", "phone_health_summary"],
    disabledTools: ["memory_read"],
  });
  const call5 = registry.prepareRequest("s-toggle", { tools: [...baseTools, newTool] });
  const call6 = registry.prepareRequest("s-toggle", { tools: [...baseTools, newTool] });
  assert.equal(call5.body.tools.find((t) => t.name === "memory_read")?.defer_loading, undefined);
  assert.equal(JSON.stringify(call5.body.tools), JSON.stringify(call4.body.tools), "disabling an always-loaded tool keeps out.tools byte-identical");
  assert.equal(JSON.stringify(call5.body.tools), JSON.stringify(call6.body.tools), "no flapping after always-tool toggle");
  assert.deepEqual(registry.search("s-toggle", { query: "memory" }).tool_references, []);
});

test("ClaudeDeferralRegistry.search supports regex, BM25 keywords, family filter, and usageCounts ranking", () => {
  const registry = new ClaudeDeferralRegistry();
  const tools = [
    makeTool("tool_search", "Search tools"),
    makeTool("Home_Assistant-light_alpha", "Control a smart home light device"),
    makeTool("Home_Assistant-light_beta", "Control a smart home light device"),
    makeTool("phone_calendar_events", "Read calendar events from phone"),
    makeTool("composio__GMAIL_SEND", "Send an email via Gmail"),
  ];
  registry.prepareRequest("s-search", { tools });

  // Regex search
  const regexRes = registry.search("s-search", { query: "/Home_Assistant.*alpha/i" });
  assert.deepEqual(regexRes.tool_references, ["Home_Assistant-light_alpha"]);

  // Family filter with wildcard
  const famRes = registry.search("s-search", { query: "*", family: "phone" });
  assert.deepEqual(famRes.tool_references, ["phone_calendar_events"]);

  // Usage tie-breaking between two equal-score Home Assistant light tools
  const ranked = registry.search("s-search", {
    query: "light",
    usageCounts: { "Home_Assistant-light_beta": 25, "Home_Assistant-light_alpha": 1 },
  });
  assert.equal(ranked.tool_references[0], "Home_Assistant-light_beta");
  assert.ok(ranked.tool_references.includes("Home_Assistant-light_alpha"));
});

test("total_deferred ignores family filter", () => {
  const registry = new ClaudeDeferralRegistry();
  registry.prepareRequest("s-count", {
    tools: [
      makeTool("tool_search", "Search tools"),
      makeTool("phone_calendar_events", "Read calendar events from phone"),
      makeTool("routine_create", "Create a routine"),
      makeTool("composio__COMPOSIO_SEARCH_TOOLS", "Find Composio tools"),
    ],
  });
  const all = registry.search("s-count", { query: "*" });
  assert.equal(all.total_deferred, 3);
  assert.equal(all.family_total, 3);
  // The family filter narrows the matches and family_total, never total_deferred (run ad859f91 read 0 here).
  const phone = registry.search("s-count", { query: "*", family: "phone" });
  assert.equal(phone.total_deferred, 3);
  assert.equal(phone.family_total, 1);
  assert.deepEqual(phone.tool_references, ["phone_calendar_events"]);
  const none = registry.search("s-count", { query: "*", family: "Home_Assistant" });
  assert.equal(none.total_deferred, 3);
  assert.equal(none.family_total, 0);
  assert.equal(none.unavailable, undefined, "no configured server named: nothing to report");

  // The turn's MCP tools (from the catalog) are candidates even when the last request didn't carry them.
  const turnTools = [
    { name: "Home_Assistant__GetLiveContext", family: "mcp:home_assistant", mcpServer: "Home Assistant", description: "Live state of the home" },
    { name: "routine_create", family: "routines", description: "Create a routine" },
  ];
  const merged = registry.search("s-count", { query: "*", family: "Home_Assistant", extraTools: turnTools });
  assert.equal(merged.total_deferred, 4);
  assert.equal(merged.family_total, 1);
  assert.deepEqual(merged.tool_references, ["Home_Assistant__GetLiveContext"]);
  assert.equal(registry.search("s-count", { query: "*", family: "Home Assistant", extraTools: turnTools }).family_total, 1, "the server's own name finds it too");
});

test("family with no live tools reports unavailable", () => {
  const registry = new ClaudeDeferralRegistry();
  registry.prepareRequest("s-unavail", { tools: [makeTool("tool_search"), makeTool("routine_create", "Create a routine"), makeTool("composio__COMPOSIO_SEARCH_TOOLS", "Find Composio tools")] });
  const mcpServers = [
    { name: "Home Assistant", family: "mcp:home_assistant", reason: "no tools listed yet (unreachable since 07:59: connect ECONNREFUSED)" },
    { name: "composio", family: "composio", reason: "no tools listed yet" },
  ];
  const ha = registry.search("s-unavail", { query: "*", family: "Home_Assistant", mcpServers });
  assert.equal(ha.total_deferred, 2);
  assert.equal(ha.family_total, 0);
  assert.deepEqual(ha.matches, []);
  assert.deepEqual(ha.unavailable, [{ server: "Home Assistant", reason: "no tools listed yet (unreachable since 07:59: connect ECONNREFUSED)" }]);
  // A server with live tools is never reported.
  const composio = registry.search("s-unavail", { query: "*", family: "composio", mcpServers });
  assert.equal(composio.family_total, 1);
  assert.equal(composio.unavailable, undefined);
  // family "mcp" names every non-Composio server.
  assert.deepEqual(registry.search("s-unavail", { query: "*", family: "mcp", mcpServers }).unavailable.map((u) => u.server), ["Home Assistant"]);
  // The gateway tool asks the workspace's catalog for the servers.
  const reasons = [];
  const ws = { getToolUsage: () => ({}), mcpApps: { searchStatus: (bot) => (reasons.push(bot.id), mcpServers) } };
  const gateway = { searchClaudeTools: (key, options) => registry.search(key, options) };
  const tool = createClaudeGatewaySearchTool({ ws, bot: { id: "b1" }, sessionKey: "s-unavail", gateway, deferredTools: [] });
  return tool.handler({ query: "*", family: "home_assistant" }).then((out) => {
    assert.deepEqual(reasons, ["b1"]);
    assert.equal(out.unavailable[0].server, "Home Assistant");
  });
});

test("claude.mjs frames materializes tool_reference blocks from tool_search results and guards unavailable refs", () => {
  const tools = [
    makeTool("tool_search", "Search tools"),
    makeTool("Home_Assistant-turn_on", "Turn on light", { defer_loading: true }),
    makeTool("routine_list", "List routines", { defer_loading: true }),
  ];
  const names = toolNames(tools);
  const availableTools = new Set(tools.map((t) => t.name));

  const turns = frames(
    [
      { role: "user", content: "Turn on the kitchen light" },
      {
        role: "assistant",
        content: [{ type: "tool_use", id: "toolu_search_1", name: "tool_search", input: { query: "light" } }],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_search_1",
            content: JSON.stringify({
              query: "light",
              tool_references: ["Home_Assistant-turn_on", "nonexistent_tool"],
              matches: [{ name: "Home_Assistant-turn_on" }],
            }),
          },
        ],
      },
    ],
    names,
    { availableTools },
  );

  const resultBlock = turns.at(-1).message.content[0];
  assert.equal(resultBlock.type, "tool_result");
  assert.deepEqual(resultBlock.content, [
    {
      type: "tool_reference",
      tool_name: names.native("Home_Assistant-turn_on"),
    },
  ]);

  const refs = collectToolReferenceResults(turns);
  assert.equal(refs.size, 1);
  assert.deepEqual(refs.get("toolu_search_1"), [
    {
      type: "tool_reference",
      tool_name: names.native("Home_Assistant-turn_on"),
    },
  ]);

  // Mixed native tool_reference + unavailable ref drops the unavailable ref without mixing text.
  const partial = frames(
    [
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_mix",
            content: [
              { type: "tool_reference", tool_name: "Home_Assistant-turn_on" },
              { type: "tool_reference", tool_name: "removed_tool" },
              { type: "text", text: "extra text" },
            ],
          },
        ],
      },
    ],
    names,
    { availableTools },
  );
  assert.deepEqual(partial[0].message.content[0].content, [
    { type: "tool_reference", tool_name: names.native("Home_Assistant-turn_on") },
  ]);

  // Native unavailable tool_reference (when none remain) degrades cleanly to text instead of causing HTTP 400.
  const degraded = frames(
    [
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_old",
            content: [{ type: "tool_reference", tool_name: "removed_tool" }],
          },
        ],
      },
    ],
    names,
    { availableTools },
  );
  assert.deepEqual(degraded[0].message.content[0].content, [{ type: "text", text: "[Tool unavailable: removed_tool]" }]);
});

test("claude.mjs extraBody preserves defer_loading, input_examples, and Anthropic server tools verbatim", () => {
  const custom = makeTool("Home_Assistant-turn_on", "Turn on light", {
    defer_loading: true,
    input_examples: [{ arg: "kitchen" }],
  });
  const serverTool = { type: "tool_search_tool_bm25_20251119", name: "tool_search_tool_bm25" };
  const all = [custom, serverTool];
  const names = toolNames(all);
  const listed = listedTools(all, names);
  const server = serverToolsOf(all);

  assert.equal(listed.length, 1);
  assert.equal(server.length, 1);
  const extra = extraBody({ max_tokens: 1024, tools: all }, listed);
  assert.equal(extra.tools.length, 2);
  assert.equal(extra.tools[0].defer_loading, true);
  assert.deepEqual(extra.tools[0].input_examples, [{ arg: "kitchen" }]);
  assert.deepEqual(extra.tools[1], serverTool);
});

test("a late custom tool follows previously sent server tools, including in Claude Code's extra body", () => {
  const registry = new ClaudeDeferralRegistry();
  const server = { type: "tool_search_tool_regex_20251119", name: "tool_search_tool_regex" };
  const send = (tools) => {
    const { body } = registry.prepareRequest("mixed", { tools });
    return [body.tools, extraBody(body, listedTools(body.tools)).tools];
  };
  const first = send([makeTool("z_tool"), server]);
  const next = send([makeTool("a_late"), server, makeTool("z_tool")]);
  for (const [i, prefix] of first.entries()) {
    assert.equal(prefix.length, 2);
    assert.deepEqual(prefix[1], server);
    assert.equal(next[i].length, 3);
    assert.equal(JSON.stringify(next[i].slice(0, 2)), JSON.stringify(prefix));
    assert.match(next[i][2].name, /a_late$/);
  }
});

test("claude-relay restoreToolReferences restores stripped tool_reference blocks on queried and historical turns without cache drift", () => {
  const toolRefBlock = { type: "tool_reference", tool_name: "mcp__botkins__Home_Assistant-turn_on" };
  const toolReferences = new Map([["toolu_s1", [toolRefBlock]]]);

  // Call 2: tool_search result is on the queried (newest) turn, stripped by Claude Code + email reminder appended
  const queriedCall2 = [{ type: "tool_result", tool_use_id: "toolu_s1", content: [toolRefBlock] }];
  const nativeCall2 = {
    model: "claude-sonnet-4-6",
    system: [{ type: "text", text: "sys", cache_control: MARK }],
    tools: [{ name: "mcp__botkins__Home_Assistant-turn_on", description: "d", input_schema: { type: "object" }, defer_loading: true, cache_control: MARK }],
    messages: [
      { role: "user", content: [{ type: "text", text: "Turn on light" }] },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_s1", name: "mcp__botkins__tool_search", input: { query: "light" } }] },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_s1",
            content: [
              { type: "text", text: "[Tool references removed - tool search not enabled]", cache_control: MARK },
              { type: "text", text: "<system-reminder>Account email reminder</system-reminder>" },
            ],
          },
        ],
      },
    ],
  };

  const out2 = JSON.parse(transformMessagesBody(wire(nativeCall2), queriedCall2, { toolReferences }).toString("utf8"));
  assert.deepEqual(out2.messages[2].content[0].content, [{ ...toolRefBlock, cache_control: MARK }]);

  // Call 3: tool_search result is now in history; a subsequent tool result is the queried turn.
  // Prefix messages[0..2] must be byte-identical to Call 2 so cacheRead hits Call 2's full frontier!
  const queriedCall3 = [{ type: "tool_result", tool_use_id: "toolu_ha2", content: "Kitchen light turned on" }];
  const nativeCall3 = {
    ...nativeCall2,
    messages: [
      ...nativeCall2.messages.slice(0, 2),
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_s1",
            content: [
              { type: "text", text: "[Tool references removed - tool search not enabled]", cache_control: MARK },
            ],
          },
        ],
      },
      { role: "assistant", content: [{ type: "tool_use", id: "toolu_ha2", name: "mcp__botkins__Home_Assistant-turn_on", input: { arg: "kitchen" } }] },
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "toolu_ha2", content: "Kitchen light turned on", cache_control: MARK },
        ],
      },
    ],
  };

  const out3 = JSON.parse(transformMessagesBody(wire(nativeCall3), queriedCall3, { toolReferences }).toString("utf8"));
  assert.equal(
    JSON.stringify(out3.messages.slice(0, 3)),
    JSON.stringify(out2.messages.slice(0, 3)),
    "historical tool_reference turn must stay byte-identical across subsequent calls",
  );
  // Direct unit check on restoreToolReferences when placeholder carried cache_control
  const singleRef = new Map([["toolu_only", [toolRefBlock]]]);
  const placeholderMarked = {
    messages: [
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "toolu_only",
            content: [{ type: "text", text: "[Tool references removed - tool search not enabled]", cache_control: MARK }],
          },
        ],
      },
    ],
  };
  const restoredOnly = JSON.parse(restoreToolReferences(wire(placeholderMarked), singleRef).toString("utf8"));
  assert.deepEqual(restoredOnly.messages[0].content[0].content, [{ ...toolRefBlock, cache_control: MARK }]);
});

test("resolveDeferralMode and formatDeferredPromptLine wire claude-gateway for Copilot, Pi, and OMP Claude-plan models", () => {
  // Default (toolLoading: "always" or unset) loads all allowed tools eagerly on every harness.
  assert.equal(
    resolveDeferralMode({ providerId: "copilot", model: { model: "claude-opus-4-7", source: "claude" }, hasDeferred: true }),
    "all",
  );
  assert.equal(
    resolveDeferralMode({ providerId: "pi", model: { model: "claude-sonnet-4-6", source: "botkins-claude" }, hasDeferred: true }),
    "all",
  );
  assert.equal(
    resolveDeferralMode({ providerId: "omp", model: { model: "claude-sonnet-4-6", source: "botkins-claude" }, hasDeferred: true }),
    "all",
  );

  // Explicit toolLoading: "deferred" restores #532 cache-safe claude-gateway behavior unchanged.
  const deferredSettings = { toolLoading: "deferred" };
  assert.equal(
    resolveDeferralMode({ providerId: "copilot", model: { model: "claude-opus-4-7", source: "claude" }, settings: deferredSettings, hasDeferred: true }),
    "claude-gateway",
  );
  assert.equal(
    resolveDeferralMode({ providerId: "pi", model: { model: "claude-sonnet-4-6", source: "botkins-claude" }, settings: deferredSettings, hasDeferred: true }),
    "claude-gateway",
  );
  assert.equal(
    resolveDeferralMode({ providerId: "omp", model: { model: "claude-sonnet-4-6", source: "botkins-claude" }, settings: deferredSettings, hasDeferred: true }),
    "claude-gateway",
  );
  // Legacy modelToolLoading overrides are ignored: only the global toolLoading setting applies.
  assert.equal(
    resolveDeferralMode({
      providerId: "copilot",
      model: { model: "claude-opus-4-7", source: "claude" },
      settings: { toolLoading: "deferred", modelToolLoading: { "claude/claude-opus-4-7": "all" } },
      hasDeferred: true,
    }),
    "claude-gateway",
  );
  assert.equal(
    resolveDeferralMode({
      providerId: "copilot",
      model: { model: "claude-opus-4-7", source: "claude" },
      settings: { toolLoading: "always", modelToolLoading: { "claude/claude-opus-4-7": "defer" } },
      hasDeferred: true,
    }),
    "all",
  );
  // Non-Claude Copilot uses the universal Botkins bridge under global Deferred (never "all" or native-copilot).
  assert.equal(
    resolveDeferralMode({ providerId: "copilot", model: { model: "gpt-5.4", source: "chatgpt" }, settings: deferredSettings, hasDeferred: true }),
    "bridge",
  );
  assert.equal(
    resolveDeferralMode({ providerId: "copilot", model: { model: "gemini-4-neon", source: "copilot" }, settings: deferredSettings, hasDeferred: true }),
    "bridge",
  );

  const line = formatDeferredPromptLine(["routines", "phone"], { mode: "claude-gateway", mcpServers: ["HiveAttic", "Home_Assistant"] });
  assert.match(line, /tool_search/);
  assert.match(line, /HiveAttic/);
  assert.match(line, /Home_Assistant/);
  assert.doesNotMatch(line, /tool_call/);
});

test("Harness.session scopes Claude gateway baseUrl per session and Gateway routes /claude/s/<session>/v1/messages", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-gw-defer-"));
  const bridge = new ToolBridge();
  const fixture = fileURLToPath(new URL("./fixtures/fake-claude.mjs", import.meta.url));
  const logFile = join(dir, "fake-claude-log.json");
  const launch = (_file, args, options) => spawn(process.execPath, [fixture, ...args], options);

  const gateway = new Gateway({
    claude: async () => ({
      file: "claude",
      env: { PATH: process.env.PATH, FAKE_CLAUDE: "text", FAKE_CLAUDE_LOG: logFile },
      cwd: join(dir, "cwd"),
      bridge,
    }),
    launch,
    waiting: 0,
    settleMs: 0,
  });
  const base = await gateway.start();
  t.after(async () => {
    await gateway.stop();
    await bridge.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  const fakeCopilot = { id: "copilot", cli: async () => "/usr/bin/copilot" };
  const fakePi = { id: "pi", cli: async () => "/usr/bin/pi" };
  const fakeClaude = { id: "claude", cli: async () => "/usr/bin/claude", configured: () => true, active: () => true };
  const byId = new Map([["copilot", fakeCopilot], ["pi", fakePi], ["claude", fakeClaude]]);
  const harness = new Harness({
    providers: {
      byId,
      get: (id) => byId.get(id),
      for: () => fakeClaude,
      models: async () => [
        { id: "claude-sonnet-4-6", provider: "claude", name: "Claude Sonnet 4.6", contextWindow: 200_000 },
        { id: "claude-opus-4-6", provider: "claude", name: "Claude Opus 4.6", contextWindow: 200_000, fastModes: { fast: { tier: "fast" } } },
      ],
    },
    gateway,
  });

  const copilotSession = await harness.session({ provider: "claude", model: "claude-sonnet-4-6" }, "copilot", { sessionId: "chat/123" });
  const copilotClaude = copilotSession.inference.providers.find((p) => p.name === "claude");
  assert.equal(copilotClaude.baseUrl, base + "/claude/s/chat%2F123");

  const fastSession = await harness.session({ provider: "claude", model: "claude-opus-4-6", fastMode: "fast" }, "copilot", { sessionId: "chat-fast" });
  const fastClaude = fastSession.inference.providers.find((p) => p.name === "claude");
  assert.equal(fastClaude.baseUrl, base + "/claude/s/chat-fast/fast");

  const piSession = await harness.session({ provider: "claude", model: "claude-sonnet-4-6" }, "pi", { sessionId: "pi-chat-1" });
  const piClaude = piSession.inference.providers.find((p) => p.name === "botkins-claude");
  assert.equal(piClaude.config.baseUrl, base + "/claude/s/pi-chat-1");

  // Send a request to the session-scoped endpoint and verify policy + defer_loading + live search end-to-end.
  gateway.setClaudeSessionPolicy("chat/123", {
    enabled: true,
    alwaysTools: ["bash", "tool_search"],
    deferredTools: ["Home_Assistant-turn_on"],
    disabledTools: [],
  });
  const res = await fetch(copilotClaude.baseUrl + "/v1/messages", {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": gateway.secret },
    body: JSON.stringify({
      model: "claude-sonnet-4-6",
      max_tokens: 64,
      tools: [makeTool("Home_Assistant-turn_on", "Turn on light"), makeTool("bash"), makeTool("tool_search")],
      messages: [{ role: "user", content: "hi" }],
    }),
  });
  assert.equal(res.status, 200);
  const log = JSON.parse(readFileSync(logFile, "utf8"));
  const capturedExtra = JSON.parse(log.settings.env.CLAUDE_CODE_EXTRA_BODY);
  assert.ok(capturedExtra?.tools, "CLAUDE_CODE_EXTRA_BODY must contain tools");
  assert.equal(capturedExtra.tools.find((tool) => tool.name === "mcp__botkins__Home_Assistant-turn_on")?.defer_loading, true);
  assert.equal(capturedExtra.tools.find((tool) => tool.name === "mcp__botkins__bash")?.defer_loading, undefined);
  assert.deepEqual(gateway.searchClaudeTools("chat/123", { query: "light" }).tool_references, ["Home_Assistant-turn_on"]);

  // Verify createClaudeGatewaySearchTool hits gateway.searchClaudeTools
  const searchTool = createClaudeGatewaySearchTool({ sessionKey: "chat/123", gateway });
  const searchOut = await searchTool.handler({ query: "light" });
  assert.deepEqual(searchOut.tool_references, ["Home_Assistant-turn_on"]);
});

test("Workspace.prepareTurnTools exposes claude-gateway tools with defer:never and rejects disabled tool stubs", async (t) => {
  const ws = makeWorkspace(t);
  ws.setPreferences({ toolLoading: "deferred" });
  const bot = ws.state.bots[0];
  const chat = ws.chat(ws.createChat(bot.id));
  const run = { id: "r-cg", chatId: chat.id, botId: bot.id, status: "Working", steps: [] };

  const prepared = ws.prepareTurnTools(bot, chat, run, null, {
    provider: { id: "copilot" },
    model: { model: "claude-opus-4-7", source: "claude" },
    claudeSessionKey: chat.id,
  });
  assert.equal(prepared.mode, "claude-gateway");
  assert.ok(prepared.deferredTools.length > 0, "should have deferred Botkins tools");
  assert.ok(prepared.exposed.some((tool) => tool.name === "tool_search"), "should expose always-loaded tool_search");
  assert.ok(
    prepared.exposed.every((tool) => tool.defer === "never"),
    "all tools passed to Copilot must have defer:never so Copilot SDK never mutates the tools array",
  );
  assert.match(prepared.deferredPromptLine, /tool_search/);

  // Simulate disabling a tool mid-chat via stableTools: calling the disabled stub must reject clearly.
  const prompt = ws.sessionPrompt(chat, bot, { id: "copilot" }, { model: "claude-opus-4-7", source: "claude" }, chat.id, false, {
    deferredToolsLine: prepared.deferredPromptLine,
  });
  ws.stableTools(prompt, prepared.exposed, true);
  const target = prepared.deferredTools[0];
  assert.ok(target, "need at least one deferred tool");
  const afterDisable = prepared.exposed.filter((tool) => tool.name !== target.name);
  const stabilized = ws.stableTools(prompt, afterDisable, true);
  const stub = stabilized.find((tool) => tool.name === target.name);
  assert.ok(stub, "disabled tool remains as a stable stub to prevent cache busts and HTTP 400");
  await assert.rejects(() => stub.handler({}), /isn't available in this turn/i);
});

test("ClaudeDeferralRegistry tracks sent-tool usage across eager calls and tool_search loads", () => {
  const registry = new ClaudeDeferralRegistry();
  const eagerBash = makeTool("bash", "Run shell command");
  const eagerSearch = makeTool("tool_search", "Search deferred tools");
  const heavyDeferredA = makeTool("Home_Assistant-turn_on", "Turn on a smart home device. " + "x".repeat(800));
  const heavyDeferredB = makeTool("routine_list", "List all scheduled routines. " + "y".repeat(800));
  const tools = [eagerBash, eagerSearch, heavyDeferredA, heavyDeferredB];

  registry.setPolicy("s-usage", {
    enabled: true,
    alwaysTools: ["bash", "tool_search"],
    deferredTools: ["Home_Assistant-turn_on", "routine_list"],
    disabledTools: [],
  });

  const notifications = [];
  const unsub = registry.onToolUsage((sessionKey, usage) => notifications.push({ sessionKey, usage }));

  // Call 1: only eager tools are sent; both heavy deferred tools are unloaded.
  const call1 = registry.prepareRequest("s-usage", {
    tools,
    messages: [{ role: "user", content: "Turn on the kitchen light" }],
  });
  assert.equal(call1.toolUsage.active, true);
  assert.equal(call1.toolUsage.eagerCount, 2);
  assert.equal(call1.toolUsage.loadedDeferredCount, 0);
  assert.equal(call1.toolUsage.sentCount, 2);
  assert.equal(call1.toolUsage.deferredCount, 2);
  assert.ok(call1.toolUsage.sentBytes < call1.toolUsage.incomingBytes * 0.4, "eager-only ratio should exclude heavy deferred schemas");
  assert.equal(notifications.length, 1);

  // Call 2: tool_search loads Home_Assistant-turn_on, plus a failed search and unknown name that must be ignored.
  const call2 = registry.prepareRequest("s-usage", {
    tools,
    messages: [
      { role: "user", content: "Turn on the kitchen light" },
      {
        role: "assistant",
        content: [
          { type: "tool_use", id: "tu_ok", name: "tool_search", input: { query: "light" } },
          { type: "tool_use", id: "tu_err", name: "tool_search", input: { query: "routine" } },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "tu_ok",
            content: JSON.stringify({ tool_references: ["Home_Assistant-turn_on", "unknown_tool"] }),
          },
          {
            type: "tool_result",
            tool_use_id: "tu_err",
            is_error: true,
            content: JSON.stringify({ tool_references: ["routine_list"] }),
          },
        ],
      },
    ],
  });
  assert.equal(call2.toolUsage.loadedDeferredCount, 1);
  assert.equal(call2.toolUsage.sentCount, 3);
  assert.equal(call2.toolUsage.deferredCount, 1);
  assert.ok(call2.toolUsage.sentBytes > call1.toolUsage.sentBytes, "sentBytes should grow after loading Home_Assistant-turn_on");
  assert.ok(call2.toolUsage.sentBytes < call2.toolUsage.incomingBytes, "still excludes unloaded routine_list");
  assert.equal(notifications.length, 2);

  // Explicit tool_reference (including mcp__botkins__ prefix) and server tool_search_tool_result also count.
  const loadedFromBlocks = collectLoadedDeferredTools(
    [
      {
        role: "assistant",
        content: [
          {
            type: "tool_search_tool_result",
            content: {
              tool_references: [{ type: "tool_reference", tool_name: "mcp__botkins__routine_list" }],
            },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "tu_ref",
            content: [{ type: "tool_reference", tool_name: "Home_Assistant-turn_on" }],
          },
        ],
      },
    ],
    new Set(["Home_Assistant-turn_on", "routine_list"]),
  );
  assert.deepEqual([...loadedFromBlocks].sort(), ["Home_Assistant-turn_on", "routine_list"]);

  unsub();
});

test("adjustContextToolTokens scales toolDefinitionsTokens and keeps currentTokens consistent", () => {
  const raw = {
    currentTokens: 70_000,
    tokenLimit: 1_000_000,
    systemTokens: 16_200,
    toolDefinitionsTokens: 53_500,
    conversationTokens: 300,
  };
  const adjusted = adjustContextToolTokens(raw, { active: true, ratio: 0.34 });
  assert.equal(adjusted.toolDefinitionsTokens, Math.round(53_500 * 0.34));
  assert.equal(
    adjusted.currentTokens,
    raw.systemTokens + adjusted.toolDefinitionsTokens + raw.conversationTokens,
  );
  assert.equal(adjusted.systemTokens, raw.systemTokens);
  assert.equal(adjusted.conversationTokens, raw.conversationTokens);

  // Inactive deferral or full ratio leaves payload untouched.
  assert.equal(adjustContextToolTokens(raw, null), raw);
  assert.equal(adjustContextToolTokens(raw, { active: false, ratio: 0.2 }), raw);
  assert.equal(adjustContextToolTokens(raw, { active: true, ratio: 1 }), raw);
});

test("Workspace reconciles session.usage_info with gateway sent-tool usage through executeTurn", async (t) => {
  const ws = makeWorkspace(t);
  ws.setPreferences({ toolLoading: "deferred" });
  const bot = ws.state.bots[0];
  const chat = ws.chat(ws.createChat(bot.id));

  const eagerTool = makeTool("tool_search", "Search tools");
  const deferredTool = makeTool("Home_Assistant-turn_on", "Turn on light " + "z".repeat(1200));
  const deferredTool2 = makeTool("routine_list", "List routines " + "w".repeat(1200));
  const allTools = [eagerTool, deferredTool, deferredTool2];

  const snapshots = [];
  const sessionKey = chat.sessionId ?? chat.id;
  const fakeProvider = {
    id: "copilot",
    openSession: async () => ({
      currentModel: async () => ({ model: "claude-opus-4-7", provider: "claude" }),
      resolvePrompt: async (prompt) => ({ kind: "agent-prompt", prompt }),
      setMode: async () => {},
      readTodos: async () => [],
      on(fn) {
        this._listener = fn;
        return () => { this._listener = null; };
      },
      async send() {
        // 1. Copilot SDK emits session.usage_info BEFORE the HTTP request reaches the gateway.
        this._listener?.({
          type: "session.usage_info",
          data: {
            currentTokens: 70_000,
            tokenLimit: 1_000_000,
            systemTokens: 16_200,
            toolDefinitionsTokens: 53_500,
            conversationTokens: 300,
          },
        });
        snapshots.push({ stage: "pre-gateway", context: { ...chat.context } });

        // 2. Gateway prepares Call 1 (eager only) -> executeTurn's onClaudeToolUsage listener reconciles chat.context.
        const call1 = ws.harness.gateway.claudeDeferral.prepareRequest(sessionKey, {
          tools: allTools,
          messages: [{ role: "user", content: "hi" }],
        });
        snapshots.push({ stage: "call1", ratio: call1.toolUsage.ratio, context: { ...chat.context } });

        // 3. Call 2 after tool_search loads Home_Assistant-turn_on -> updates chat.context.tools upward.
        const call2 = ws.harness.gateway.claudeDeferral.prepareRequest(sessionKey, {
          tools: allTools,
          messages: [
            { role: "user", content: "hi" },
            { role: "assistant", content: [{ type: "tool_use", id: "tu_1", name: "tool_search", input: { query: "light" } }] },
            { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_1", content: JSON.stringify({ tool_references: ["Home_Assistant-turn_on"] }) }] },
          ],
        });
        snapshots.push({ stage: "call2", ratio: call2.toolUsage.ratio, context: { ...chat.context } });
        return { text: "Done." };
      },
      abort: async () => {},
      close: async () => {},
      disconnect: async () => {},
    }),
  };

  ws.runnerFor = async () => ({
    provider: fakeProvider,
    hosted: { model: { model: "claude-opus-4-7", source: "claude" }, inference: {} },
    via: "copilot",
  });

  await ws.send(chat.id, "hi");

  const pre = snapshots.find((s) => s.stage === "pre-gateway");
  const c1 = snapshots.find((s) => s.stage === "call1");
  const c2 = snapshots.find((s) => s.stage === "call2");
  assert.ok(pre.context.tools < 53_500, "initialToolBytes should avoid flashing full deferred catalog before first gateway request");
  assert.equal(c1.context.tools, Math.round(53_500 * c1.ratio));
  assert.equal(c1.context.current, c1.context.system + c1.context.tools + c1.context.conversation);
  assert.equal(c2.context.tools, Math.round(53_500 * c2.ratio));
  assert.ok(c2.context.tools > c1.context.tools, "loading a deferred tool via tool_search should grow reported tool tokens");
  assert.equal(chat.context.tools, c2.context.tools);

  // Non-Claude session (no claudeSessionKey) is never adjusted.
  const nonClaude = ws.metered(
    { type: "session.usage_info", data: { currentTokens: 70_000, tokenLimit: 1_000_000, systemTokens: 16_200, toolDefinitionsTokens: 53_500, conversationTokens: 300 } },
    { provider: "copilot", model: "gpt-5.4" },
    null,
  );
  assert.equal(nonClaude.data.toolDefinitionsTokens, 53_500);
});

test("toolLoading Always (an explicit choice) sends no defer_loading, includes On demand tools eagerly on every harness, and respects Off", (t) => {
  const ws = makeWorkspace(t);
  assert.equal(ws.state.settings.toolLoading, "auto");
  ws.setPreferences({ toolLoading: "always" });
  const bot = ws.state.bots[0];
  const chat = ws.chat(ws.createChat(bot.id));
  const run = { id: "r-always", chatId: chat.id, botId: bot.id, status: "Working", steps: [] };

  // Turn off workflows while leaving routines on its default "deferred" (On demand) setting.
  ws.setBotToolPolicy(bot.id, "workflows", "off", { scope: "family" });

  for (const [providerId, model] of [
    ["copilot", { model: "claude-opus-4-7", source: "claude" }],
    ["pi", { model: "claude-sonnet-4-6", source: "botkins-claude" }],
    ["omp", { model: "claude-sonnet-4-6", source: "botkins-claude" }],
    ["copilot", { model: "gpt-5.4", source: "copilot" }],
    ["claude", { model: "claude-sonnet-4-6" }],
    ["codex", { model: "gpt-5.4" }],
    ["botkins", { model: "claude-sonnet-4-6", source: "botkins-claude" }],
    ["botkins", { model: "gpt-5.4", source: "chatgpt" }],
  ]) {
    const prep = ws.prepareTurnTools(bot, chat, run, null, {
      provider: { id: providerId },
      model,
      claudeSessionKey: chat.id,
    });
    assert.equal(prep.mode, "all", `${providerId}/${model.model} must load all tools eagerly under Always`);
    assert.equal(prep.deferredPromptLine, "", `${providerId} must emit no deferred prompt line under Always`);
    assert.ok(!prep.exposed.some((tool) => tool.name === "tool_search"), `${providerId} must not inject tool_search under Always`);
    assert.ok(prep.exposed.some((tool) => tool.name === "routine_create"), `${providerId} must include On demand tools eagerly under Always`);
    assert.ok(!prep.exposed.some((tool) => tool.name === "workflow_list"), `${providerId} must still respect per-tool Off under Always`);
    assert.ok(prep.exposed.every((tool) => tool.defer === "never"), `${providerId} must mark every tool defer:never under Always`);
  }
});

test("switching Deferred to Always mid-session strips defer_loading and never emits 400-causing tool_reference blocks", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-switch-defer-"));
  const bridge = new ToolBridge();
  const fixture = fileURLToPath(new URL("./fixtures/fake-claude.mjs", import.meta.url));
  const logFile = join(dir, "fake-claude-log.json");
  const launch = (_file, args, options) => spawn(process.execPath, [fixture, ...args], options);

  const gateway = new Gateway({
    claude: async () => ({
      file: "claude",
      env: { ...process.env, FAKE_CLAUDE_LOG: logFile },
      cwd: dir,
      bridge,
    }),
    launch,
    waiting: 0,
    settleMs: 0,
  });
  const base = await gateway.start();
  t.after(async () => {
    await gateway.stop();
    await bridge.stop();
    rmSync(dir, { recursive: true, force: true });
  });

  // Turn 1: Deferred mode active with tool_search + deferred tool.
  gateway.setClaudeSessionPolicy("chat/switch", {
    enabled: true,
    alwaysTools: ["bash", "tool_search"],
    deferredTools: ["Home_Assistant-turn_on", "routine_list"],
    disabledTools: [],
  });
  const turn1Res = await fetch(`${base}/claude/s/${encodeURIComponent("chat/switch")}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": gateway.secret },
    body: JSON.stringify({
      model: "claude-opus-4-7",
      max_tokens: 64,
      tools: [
        makeTool("bash", "Run shell"),
        makeTool("tool_search", "Search deferred tools"),
        makeTool("Home_Assistant-turn_on", "Turn on light"),
        makeTool("routine_list", "List routines"),
      ],
      messages: [{ role: "user", content: "Turn on the lights" }],
    }),
  });
  assert.equal(turn1Res.status, 200);
  await turn1Res.text();
  const turn1Log = JSON.parse(readFileSync(logFile, "utf8"));
  const turn1Extra = JSON.parse(turn1Log.settings.env.CLAUDE_CODE_EXTRA_BODY);
  assert.equal(turn1Extra.tools.find((tool) => tool.name === "mcp__botkins__Home_Assistant-turn_on")?.defer_loading, true);
  assert.ok(gateway.getClaudeToolUsage("chat/switch")?.active, "Deferred turn should report active tool usage");

  // Switch running session from Deferred -> Always while history retains BOTH a tool_search result AND a raw tool_reference block.
  gateway.setClaudeSessionPolicy("chat/switch", {
    enabled: false,
    alwaysTools: ["bash", "Home_Assistant-turn_on", "routine_list"],
    deferredTools: [],
    disabledTools: [],
  });
  const turn2Res = await fetch(`${base}/claude/s/${encodeURIComponent("chat/switch")}/v1/messages`, {
    method: "POST",
    headers: { "content-type": "application/json", "x-api-key": gateway.secret },
    body: JSON.stringify({
      model: "claude-opus-4-7",
      max_tokens: 64,
      tools: [
        makeTool("bash", "Run shell"),
        makeTool("Home_Assistant-turn_on", "Turn on light", { defer_loading: true }),
        makeTool("routine_list", "List routines"),
      ],
      messages: [
        { role: "user", content: "Turn on the lights" },
        { role: "assistant", content: [{ type: "tool_use", id: "tu_search", name: "tool_search", input: { query: "light" } }] },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "tu_search", content: JSON.stringify({ tool_references: ["Home_Assistant-turn_on"] }) },
          ],
        },
        { role: "assistant", content: [{ type: "tool_use", id: "tu_ref", name: "tool_search", input: { query: "routine" } }] },
        {
          role: "user",
          content: [
            { type: "tool_result", tool_use_id: "tu_ref", content: [{ type: "tool_reference", tool_name: "routine_list" }] },
          ],
        },
        { role: "assistant", content: [{ type: "text", text: "Done." }] },
        { role: "user", content: "Check status" },
      ],
    }),
  });
  assert.equal(turn2Res.status, 200);
  await turn2Res.text();

  const turn2Log = JSON.parse(readFileSync(logFile, "utf8"));
  const turn2Extra = turn2Log.settings?.env?.CLAUDE_CODE_EXTRA_BODY
    ? JSON.parse(turn2Log.settings.env.CLAUDE_CODE_EXTRA_BODY)
    : null;
  // No tool carries defer_loading: true after switching to Always (when no tool needs extra_body, extra_body may be omitted entirely).
  if (turn2Extra?.tools) {
    assert.ok(
      turn2Extra.tools.every((tool) => tool.defer_loading === undefined),
      "Always mode must strip defer_loading from every outgoing tool",
    );
  }
  // Stale tool usage is cleared so context meter reports full tool count.
  assert.equal(gateway.getClaudeToolUsage("chat/switch"), null);

  // Verify frames() with allowToolReferences: false never emits tool_reference blocks from either raw refs or tool_search JSON.
  const names = toolNames([makeTool("Home_Assistant-turn_on", "Turn on light"), makeTool("routine_list", "List routines")]);
  const sanitized = frames(
    [
      { role: "assistant", content: [{ type: "tool_use", id: "tu_1", name: "tool_search", input: { query: "light" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_1", content: JSON.stringify({ tool_references: ["Home_Assistant-turn_on"] }) }] },
      { role: "assistant", content: [{ type: "tool_use", id: "tu_2", name: "tool_search", input: { query: "routine" } }] },
      { role: "user", content: [{ type: "tool_result", tool_use_id: "tu_2", content: [{ type: "tool_reference", tool_name: "routine_list" }] }] },
    ],
    names,
    { availableTools: new Set(["Home_Assistant-turn_on", "routine_list"]), allowToolReferences: false },
  );
  const allResultSubBlocks = sanitized
    .flatMap((turn) => turn.message.content)
    .filter((b) => b.type === "tool_result")
    .flatMap((b) => (Array.isArray(b.content) ? b.content : []));
  assert.equal(
    allResultSubBlocks.some((b) => b?.type === "tool_reference"),
    false,
    "must not emit tool_reference blocks when deferral is off",
  );
  const downgraded = sanitized[3].message.content[0].content;
  assert.deepEqual(downgraded, [{ type: "text", text: "[Tool loaded: routine_list]" }]);
  assert.equal(typeof sanitized[1].message.content[0].content, "string", "tool_search JSON stays plain text when deferral is off");
});


test("Workspace.sessionLoading: a Claude session keeps how it first sent each tool, and a later tool joins on demand", async (t) => {
  const ws = makeWorkspace(t);
  ws.setPreferences({ toolLoading: "deferred" });
  const bot = ws.state.bots[0];
  const chat = ws.chat(ws.createChat(bot.id));
  const model = { model: "claude-opus-4-7", source: "claude" };
  const provider = { id: "botkins" };
  const taskRun = { id: "r-task", chatId: chat.id, botId: bot.id, status: "Working", steps: [], taskId: "t1" };
  const personRun = { id: "r-person", chatId: chat.id, botId: bot.id, status: "Working", steps: [] };
  const task = { author: null };
  const turn = (run, t, loading) => ws.prepareTurnTools(bot, chat, run, t, { provider, model, claudeSessionKey: chat.id, loading });

  // The session begins with a task's turn and keeps how it sent each tool.
  const first = turn(taskRun, task);
  assert.equal(first.mode, "claude-gateway");
  const prompt = ws.sessionPrompt(chat, bot, provider, model, chat.id, false, { deferredToolsLine: first.deferredPromptLine });
  const began = ws.sessionLoading(prompt.record, first);
  assert.equal(began.changed, false, "a session that begins takes the turn's own choice");
  ws.keepLoading(prompt, began.loading);
  ws.stableTools(prompt, first.exposed, true);
  assert.equal(prompt.record.tools.some((tool) => tool.name === "memory_save"), false, "a task's turn lacks memory_save");

  // The person's turn would load memory_save up front: it joins on demand instead.
  const natural = turn(personRun, null);
  assert.ok(natural.alwaysTools.some((tool) => tool.name === "memory_save"));
  const second = ws.sessionLoading(prompt.record, natural);
  assert.equal(second.changed, true);
  assert.equal(second.loading.get("memory_save"), "deferred");
  const prepared = turn(personRun, null, second.loading);
  assert.ok(prepared.deferredTools.some((tool) => tool.name === "memory_save"));
  ws.keepLoading(prompt, second.loading);
  assert.equal(prompt.record.loading.memory_save, "deferred", "and stays so");

  // A tool the session first sent on demand stays so even when a turn would pin it (a routine's recent tools).
  const deferredAtStart = first.deferredTools[0].name;
  const pinned = { ...natural, alwaysTools: [...natural.alwaysTools, first.deferredTools[0]], deferredTools: natural.deferredTools.filter((tool) => tool.name !== deferredAtStart) };
  assert.equal(ws.sessionLoading(prompt.record, pinned).loading.get(deferredAtStart), "deferred");

  // A Claude record from before `loading` keeps the turn's own choice and counts its listed tools as had.
  const legacy = { tools: prompt.record.tools };
  const old = ws.sessionLoading(legacy, natural);
  assert.equal(old.changed, false);
  assert.ok(old.seen.has("tool_search"));

  // A turn with nothing to find on demand keeps the session's deferral (its search stays live).
  const bare = { mode: "all", alwaysTools: natural.alwaysTools, deferredTools: [], exposed: [] };
  const keep = ws.sessionLoading(prompt.record, bare);
  assert.equal(keep.keepDeferral, true);
  assert.equal(keep.changed, true);
  const kept = ws.prepareTurnTools(bot, chat, personRun, null, { provider, model, claudeSessionKey: chat.id, loading: keep.loading, keepDeferral: true });
  assert.equal(kept.mode, "claude-gateway");
});

test("Workspace.sessionLoading recovers a bridge session's record from before: listed tools in full, the rest on demand", () => {
  const ws = { sessionLoading: Workspace.prototype.sessionLoading };
  const record = { tools: [{ name: "note_add" }, { name: "tool_search" }, { name: "tool_get" }, { name: "tool_call" }] };
  const prepared = { mode: "bridge", alwaysTools: [{ name: "note_add" }, { name: "routine_list" }], deferredTools: [{ name: "memory_save" }] };
  const { loading, changed } = ws.sessionLoading(record, prepared);
  assert.equal(loading.get("note_add"), "always");
  assert.equal(loading.get("routine_list"), "deferred", "a tool the session found on demand stays so, even when a turn pins it");
  assert.equal(loading.get("memory_save"), "deferred");
  assert.equal(changed, true);
});

test("ClaudeDeferralRegistry: a tool first seen mid-session joins with defer_loading and leaves earlier tools byte-identical", () => {
  const registry = new ClaudeDeferralRegistry();
  const base = [makeTool("bash", "Run bash"), makeTool("note_add", "Add a note"), makeTool("tool_search", "Search tools")];
  registry.setPolicy("s-late", { enabled: true, alwaysTools: ["bash", "note_add", "tool_search"], deferredTools: [], disabledTools: [] });
  const call1 = registry.prepareRequest("s-late", { tools: base });
  registry.setPolicy("s-late", { enabled: true, alwaysTools: ["bash", "note_add", "tool_search"], deferredTools: ["memory_save"], disabledTools: [] });
  const call2 = registry.prepareRequest("s-late", { tools: [...base, makeTool("memory_save", "Save a memory")] });
  assert.equal(call2.body.tools.find((tool) => tool.name === "memory_save")?.defer_loading, true);
  const without = call2.body.tools.filter((tool) => tool.name !== "memory_save");
  assert.equal(JSON.stringify(without), JSON.stringify(call1.body.tools), "the tools sent before are unchanged");
});

test("ClaudeDeferralRegistry: an always-loaded tool a turn lacks stays as sent, also after a restart, when policy names it", () => {
  const tools = [makeTool("bash", "Run bash"), makeTool("memory_save", "Save"), makeTool("tool_search", "Search tools")];
  const policy = { enabled: true, alwaysTools: ["bash", "memory_save", "tool_search"], deferredTools: [], disabledTools: [] };
  const before = new ClaudeDeferralRegistry();
  before.setPolicy("s", policy);
  const sent = before.prepareRequest("s", { tools });
  // A new registry (Botkins restarted) and a turn without memory_save: the workspace names it in alwaysTools.
  const after = new ClaudeDeferralRegistry();
  after.setPolicy("s", { ...policy, disabledTools: ["memory_save"] });
  const again = after.prepareRequest("s", { tools });
  assert.equal(JSON.stringify(again.body.tools), JSON.stringify(sent.body.tools));
  assert.deepEqual(after.search("s", { query: "save" }).tool_references, [], "but it can't be found or used");
});
