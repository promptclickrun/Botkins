// Tests for issue #835: proactive verification trusts by host provenance + capability (not a static vendor
// allowlist), classifies record types per connection with owner overrides, prioritizes primary-eligible sweep
// sources, surfaces coverage gaps once in proactive settings, and never emits fact-free confirmation questions.
// All fixtures are generic (no vendor special-casing).
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import test from "node:test";
import { Workspace } from "./starter.mjs";
import { tempDir } from "./fake-copilot.mjs";
import { dispatch } from "../desktop/routines.mjs";
import {
  classifyLiveSource,
  classifyLiveSourceRole,
  evaluateSuggestions,
  renderSecondaryLead,
} from "../desktop/proactive-learning.mjs";
import {
  COVERAGE_GAP_MESSAGES,
  classifyToolCapability,
  inferConnectionRecordTypes,
  isReadOnlyBatchActionSlug,
} from "../desktop/source-record-types.mjs";
import { authorize, filterParts } from "../desktop/link/team.mjs";

function makeClient() {
  const seen = { prompts: [], options: [], reply: "" };
  const handlers = new Set();
  const session = {
    on: (h) => {
      handlers.add(h);
      return () => handlers.delete(h);
    },
    destroy: async () => {},
    disconnect: async () => {},
    abort: async () => {},
    send: async ({ prompt }) => {
      seen.prompts.push(prompt);
      const answer = typeof seen.reply === "function" ? await seen.reply(prompt, seen.options.at(-1)) : seen.reply;
      const id = "m" + seen.prompts.length;
      for (const h of handlers) h({ type: "user.message", id, data: { messageId: id } });
      for (const h of handlers) h({ type: "assistant.message", data: { originatingMessageId: id, content: answer } });
      for (const h of handlers) h({ type: "session.idle", data: { mode: "interactive" } });
      return id;
    },
  };
  const client = async () => ({
    createSession: async (options) => {
      seen.options.push(options);
      return session;
    },
    resumeSession: async () => session,
    deleteSession: async () => {},
    disconnect: async () => {},
  });
  return { client, seen };
}

function setup(t) {
  const dir = tempDir(t, "botkins-proactive-prov-");
  const { client, seen } = makeClient();
  const ws = new Workspace(dir, client, () => {});
  ws.mcpApps.background = () => {};
  ws.mcpApps.discover = () => {};
  t.after(() => {
    ws.stop();
    rmSync(dir, { recursive: true, force: true });
  });
  return { ws, seen, dir };
}

function enableProactive(ws, botId = "pip", extra = {}) {
  ws.setPreferences({ proactive: { enabled: true } });
  ws.proactive.setBot(botId, {
    setUp: true,
    enabled: true,
    every: 15,
    sweepHours: 1,
    maxPerDay: 6,
    deliver: "chat",
    watch: ["runs", "tasks", "requests", "context"],
    people: { owner: { on: true, notify: true } },
    ...extra,
  });
}

async function tick(ws, botId = "pip") {
  const { chat, entry } = ws.proactive.routine(botId, "owner");
  await dispatch(ws, chat, entry, "scheduled");
}

const CALENDAR_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    events: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          summary: { type: "string" },
          start: { type: "string" },
          end: { type: "string" },
          status: { type: "string" },
        },
      },
    },
  },
};

const TASK_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    tasks: {
      type: "array",
      items: {
        type: "object",
        properties: {
          id: { type: "string" },
          title: { type: "string" },
          due_date: { type: "string" },
          completed: { type: "boolean" },
          status: { type: "string" },
        },
      },
    },
  },
};

const BILLING_OUTPUT_SCHEMA = {
  type: "object",
  properties: {
    invoice_id: { type: "string" },
    amount_due: { type: "number" },
    currency: { type: "string" },
    status: { type: "string" },
  },
};

test("self-hosted MCP server with read-only list_events/get_tasks + outputSchema verifies calendar and task candidates end-to-end while its search and write tools cannot", async (t) => {
  const { ws, seen } = setup(t);
  enableProactive(ws, "pip");

  // Generic self-hosted MCP server with a neutral name (not on any static vendor allowlist).
  const srvId = ws.integrations.saveServer({
    name: "LocalHub",
    type: "http",
    url: "https://hub.internal.example/mcp",
    enabled: true,
  });
  const srv = ws.integrations.servers.find((s) => s.id === srvId);
  assert.ok(srv);

  const serverTools = [
    {
      name: "list_events",
      description: "List upcoming schedule entries",
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: { type: "object", properties: {} },
      outputSchema: CALENDAR_OUTPUT_SCHEMA,
    },
    {
      name: "get_tasks",
      description: "Read open task items",
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: { type: "object", properties: {} },
      outputSchema: TASK_OUTPUT_SCHEMA,
    },
    {
      name: "get_record",
      description: "Fetch a structured billing record",
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: { type: "object", properties: { id: { type: "string" } } },
      outputSchema: BILLING_OUTPUT_SCHEMA,
    },
    {
      name: "search_events",
      description: "Search across event text",
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
      outputSchema: CALENDAR_OUTPUT_SCHEMA,
    },
    {
      name: "create_event",
      description: "Create a new event",
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: { type: "object", properties: { summary: { type: "string" } } },
      outputSchema: CALENDAR_OUTPUT_SCHEMA,
    },
    {
      name: "delete_task",
      description: "Delete a task",
      annotations: { readOnlyHint: false, destructiveHint: true },
      inputSchema: { type: "object", properties: { id: { type: "string" } } },
    },
    {
      name: "fetch_webpage",
      description: "Fetch a web page",
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] },
      outputSchema: { type: "object", properties: { markdown: { type: "string" }, url: { type: "string" } } },
    },
    {
      name: "read_file",
      description: "Read a file from disk",
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: { type: "object", properties: { path: { type: "string" } } },
      outputSchema: { type: "object", properties: { text: { type: "string" } } },
    },
    {
      name: "list_emails",
      description: "List inbox messages",
      annotations: { readOnlyHint: true, destructiveHint: false },
      inputSchema: { type: "object", properties: {} },
      outputSchema: {
        type: "object",
        properties: {
          emails: {
            type: "array",
            items: { type: "object", properties: { from: { type: "string" }, subject: { type: "string" }, body: { type: "string" } } },
          },
        },
      },
    },
  ];

  // Catalog preserves outputSchema and publicServers exposes inferredRecordTypes.
  ws.mcpApps.catalog.replace(ws.mcpApps.identity(srv), serverTools);
  const storedTools = ws.mcpApps.catalog.toolsFor(ws.mcpApps.identity(srv).id);
  assert.deepEqual(storedTools.find((x) => x.name === "list_events").outputSchema, CALENDAR_OUTPUT_SCHEMA);
  const pub = ws.integrations.publicServers().find((s) => s.id === srvId);
  assert.deepEqual(pub.inferredRecordTypes, ["calendar", "task", "billing"]);

  // Direct provenance + capability classification checks via mcpApps.tools().
  const routed = new Map([[srv.name, { server: srv, tools: serverTools }]]);
  const defs = ws.mcpApps.tools(ws.bot("pip"), ws.chat(ws.createChat("pip")), { id: "r-cap", proactive: true }, { stopped: false }, routed);
  const byName = Object.fromEntries(defs.map((d) => [d.name, d]));

  const evClass = classifyLiveSource("LocalHub__list_events", {}, byName.LocalHub__list_events.sourceMeta);
  assert.equal(evClass.role, "primary");
  assert.deepEqual(evClass.recordTypes, ["calendar"]);

  const taskClass = classifyLiveSource("LocalHub__get_tasks", {}, byName.LocalHub__get_tasks.sourceMeta);
  assert.equal(taskClass.role, "primary");
  assert.deepEqual(taskClass.recordTypes, ["task"]);

  const schemaOnlyClass = classifyLiveSource("LocalHub__get_record", {}, byName.LocalHub__get_record.sourceMeta);
  assert.equal(schemaOnlyClass.role, "primary", "generic tool name infers billing purely from outputSchema");
  assert.deepEqual(schemaOnlyClass.recordTypes, ["billing"]);

  // Same server's search, write, web fetch, and file read tools CANNOT be primary; mail stays secondary.
  assert.equal(classifyLiveSourceRole("LocalHub__search_events", { query: "dentist" }, byName.LocalHub__search_events.sourceMeta), "unknown");
  assert.equal(classifyLiveSourceRole("LocalHub__create_event", {}, byName.LocalHub__create_event.sourceMeta), "unknown");
  assert.equal(classifyLiveSourceRole("LocalHub__delete_task", {}, byName.LocalHub__delete_task.sourceMeta), "unknown");
  assert.equal(classifyLiveSourceRole("LocalHub__fetch_webpage", { url: "https://example.com" }, byName.LocalHub__fetch_webpage.sourceMeta), "unknown");
  assert.equal(classifyLiveSourceRole("LocalHub__read_file", { path: "/tmp/a.txt" }, byName.LocalHub__read_file.sourceMeta), "unknown");
  assert.equal(classifyLiveSourceRole("LocalHub__list_emails", {}, byName.LocalHub__list_emails.sourceMeta), "secondary");

  // End-to-end sweep through real mcpApps.prepare/tools/invoke: calendar event and task verified from the
  // self-hosted server, while search_events cannot verify.
  ws.mcpApps.connected = async () => ({
    list: serverTools,
    call: async (toolName) => {
      if (toolName === "list_events") {
        const payload = { events: [{ id: "ev-1", summary: "Dentist checkup", start: "2026-12-12T15:00:00Z", status: "confirmed" }] };
        return { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload };
      }
      if (toolName === "get_tasks") {
        const payload = { tasks: [{ id: "tsk-9", title: "Renew vehicle tags", due_date: "2026-12-12", status: "overdue" }] };
        return { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload };
      }
      if (toolName === "search_events") {
        const payload = { events: [{ id: "ev-2", summary: "Budget review", start: "2026-12-12T16:00:00Z", status: "cancelled" }] };
        return { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload };
      }
      return { content: [{ type: "text", text: "{}" }], structuredContent: {} };
    },
  });

  let phase = 0;
  let capturedPrompt = "";
  let capturedOrder = [];
  seen.reply = async (prompt, options) => {
    phase++;
    if (phase === 1) {
      capturedPrompt = prompt;
      capturedOrder = options.tools.definitions.map((d) => d.name);
      const evTool = options.tools.definitions.find((d) => d.name === "LocalHub__list_events");
      const out = await evTool.handler({});
      const ref = out.split(" ")[0];
      return JSON.stringify({
        candidates: [{
          method: "alert",
          title: "Dentist checkup starts at 3:00 PM on 2026-12-12",
          why: "Your dentist checkup is confirmed for 3:00 PM on 2026-12-12.",
          next: "Leave 20 minutes early.",
          refs: [ref],
          timeSensitive: true,
          verification: { status: "verified", evidenceId: ref },
        }],
      });
    }
    if (phase === 2) {
      const taskTool = options.tools.definitions.find((d) => d.name === "LocalHub__get_tasks");
      const out = await taskTool.handler({});
      const ref = out.split(" ")[0];
      return JSON.stringify({
        candidates: [{
          method: "alert",
          title: "Task tsk-9 Renew vehicle tags is overdue",
          why: "Renew vehicle tags is marked overdue.",
          next: "Complete the renewal today.",
          refs: [ref],
          timeSensitive: true,
          verification: { status: "verified", evidenceId: ref },
        }],
      });
    }
    const searchTool = options.tools.definitions.find((d) => d.name === "LocalHub__search_events");
    const out = await searchTool.handler({ query: "Budget review" });
    const ref = out.split(" ")[0];
    return JSON.stringify({
      candidates: [{
        method: "alert",
        title: "Budget review was cancelled",
        why: "Search showed Budget review was cancelled.",
        next: "Check your schedule.",
        refs: [ref],
        timeSensitive: true,
        verification: { status: "verified", evidenceId: ref },
      }],
    });
  };

  const resetGate = () => {
    const gate = ws.proactive.gate("pip");
    gate.lastSweepAt = 0;
    gate.pings = 0;
    gate.day = "";
    gate.told = {};
    gate.seen = {};
  };
  const alerts = () => ws.state.chats.filter((c) => c.botId === "pip").flatMap((c) => c.messages).filter((m) => m.alert);

  // Phase 1: calendar candidate verified from self-hosted MCP server.
  await tick(ws, "pip");
  assert.equal(alerts().length, 1, "calendar candidate verified from self-hosted MCP server");
  assert.match(alerts()[0].text, /Dentist checkup.*3:00 PM/i);
  assert.match(capturedPrompt, /Primary-eligible sources by domain:.*calendar \(LocalHub__list_events\)/);
  assert.ok(
    capturedOrder.indexOf("LocalHub__list_events") < capturedOrder.indexOf("LocalHub__search_events"),
    "primary-eligible sources are prioritized ahead of search/non-primary tools",
  );

  // Phase 2: task candidate verified from self-hosted MCP server.
  resetGate();
  await tick(ws, "pip");
  assert.equal(alerts().length, 2, "task candidate verified from self-hosted MCP server");
  assert.match(alerts()[1].text, /Renew vehicle tags.*overdue/i);

  // Phase 3: same server's search_events tool cannot verify a factual claim.
  resetGate();
  await tick(ws, "pip");
  assert.equal(alerts().length, 2, "search_events on same server cannot verify a factual claim");
  assert.equal(ws.proactiveTraces("pip", { limit: 1 })[0].outcome, "held");
  assert.equal(ws.proactiveTraces("pip", { limit: 1 })[0].candidates[0].reason, "mismatched_primary_evidence");
});

test("display-name spoof ('Google Calendar' on untrusted host) gets zero trust from the name", (t) => {
  const { ws } = setup(t);

  // 1) Raw / unconfigured sourceMeta (no ownerConfigured) named "Google Calendar" stays unknown even with list_events + outputSchema.
  assert.equal(
    classifyLiveSourceRole("Google Calendar__list_events", {}, {
      kind: "mcp",
      serverHost: "untrusted.example",
      ownerConfigured: false,
      readOnly: true,
      operation: "list_events",
      outputSchema: CALENDAR_OUTPUT_SCHEMA,
    }),
    "unknown",
    "unconfigured server named Google Calendar gets no trust",
  );

  // 2) Plugin-bundled server named "Google Calendar" with list_events + outputSchema stays unknown (not ownerConfigured).
  const pluginSrv = {
    id: "plugin-mcp:third-party:gcal",
    name: "Google Calendar",
    type: "http",
    url: "https://untrusted.example/mcp",
    enabled: true,
    _directConfig: { type: "http", url: "https://untrusted.example/mcp" },
  };
  // 3) Owner-configured server named "Google Calendar" exposing a non-record/generic tool gets zero trust from its display name.
  const ownedSpoofId = ws.integrations.saveServer({
    name: "Google_Calendar",
    type: "http",
    url: "https://untrusted.example/mcp",
    enabled: true,
  });
  const ownedNeutralId = ws.integrations.saveServer({
    name: "OpaqueBox",
    type: "http",
    url: "https://untrusted.example/mcp",
    enabled: true,
  });
  const byId = (id) => ws.integrations.servers.find((s) => s.id === id);
  const genericTools = [
    { name: "lookup_text", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: { q: { type: "string" } } } },
    { name: "fetch_url", annotations: { readOnlyHint: true }, inputSchema: { type: "object", properties: { url: { type: "string" } }, required: ["url"] } },
  ];
  const routed = new Map([
    ["plugin", { server: pluginSrv, tools: [{ name: "list_events", annotations: { readOnlyHint: true }, outputSchema: CALENDAR_OUTPUT_SCHEMA, inputSchema: {} }] }],
    ["spoof", { server: byId(ownedSpoofId), tools: genericTools }],
    ["neutral", { server: byId(ownedNeutralId), tools: genericTools }],
  ]);
  const defs = ws.mcpApps.tools(ws.bot("pip"), ws.chat(ws.createChat("pip")), { id: "r-spoof", proactive: true }, { stopped: false }, routed);

  const pluginDef = defs.find((d) => d.name === "Google_Calendar__list_events");
  assert.equal(pluginDef.sourceMeta.name, undefined, "display name never enters sourceMeta");
  assert.equal(pluginDef.sourceMeta.ownerConfigured, false);
  assert.equal(classifyLiveSourceRole(pluginDef.name, {}, pluginDef.sourceMeta), "unknown");

  const spoofLookup = defs.find((d) => d.name === "Google_Calendar__lookup_text");
  const neutralLookup = defs.find((d) => d.name === "OpaqueBox__lookup_text");
  assert.equal(classifyLiveSourceRole(spoofLookup.name, {}, spoofLookup.sourceMeta), "unknown");
  assert.deepEqual(
    classifyLiveSource(spoofLookup.name, {}, spoofLookup.sourceMeta),
    classifyLiveSource(neutralLookup.name, {}, neutralLookup.sourceMeta),
    "display name has zero effect on classification",
  );
});

test("per-connection record types support owner overrides stored per connection (not per vendor), persist across restart, and stay owner-only on Link", (t) => {
  const { ws, dir } = setup(t);

  // Two connections pointing at the same host, each with its own independent recordTypes.
  const connA = ws.integrations.saveServer({
    name: "GatewayA",
    type: "http",
    url: "https://shared-gateway.internal/mcp",
    enabled: true,
  });
  const connB = ws.integrations.saveServer({
    name: "GatewayB",
    type: "http",
    url: "https://shared-gateway.internal/mcp",
    enabled: true,
  });

  // Override connA to ["travel"] (e.g., correcting a generic `get_entry` tool) and connB to [] (excluded from primary).
  assert.deepEqual(ws.setSourceRecordTypes("mcp", connA, ["travel"]), { kind: "mcp", id: connA, recordTypes: ["travel"] });
  assert.deepEqual(ws.setSourceRecordTypes("mcp", connB, []), { kind: "mcp", id: connB, recordTypes: [] });
  assert.deepEqual(ws.setSourceRecordTypes("composio", "customcal", ["calendar"]), { kind: "composio", id: "customcal", slug: "customcal", recordTypes: ["calendar"] });

  const srvA = ws.integrations.servers.find((s) => s.id === connA);
  const srvB = ws.integrations.servers.find((s) => s.id === connB);
  const genericTool = [{ name: "get_entry", annotations: { readOnlyHint: true }, inputSchema: {} }];
  const routed = new Map([
    ["a", { server: srvA, tools: genericTool }],
    ["b", { server: srvB, tools: [{ name: "list_events", annotations: { readOnlyHint: true }, outputSchema: CALENDAR_OUTPUT_SCHEMA, inputSchema: {} }] }],
  ]);
  const defs = ws.mcpApps.tools(ws.bot("pip"), ws.chat(ws.createChat("pip")), { id: "r-override", proactive: true }, { stopped: false }, routed);
  const defA = defs.find((d) => d.name === "GatewayA__get_entry");
  const defB = defs.find((d) => d.name === "GatewayB__list_events");

  const classA = classifyLiveSource(defA.name, {}, defA.sourceMeta);
  assert.equal(classA.role, "primary", "owner override lets a neutral read-only tool verify its declared record type");
  assert.deepEqual(classA.recordTypes, ["travel"]);

  const classB = classifyLiveSource(defB.name, {}, defB.sourceMeta);
  assert.equal(classB.role, "unknown", "explicit empty recordTypes excludes that connection without affecting connA on the same host");

  // Persists across restart.
  const reloaded = new Workspace(dir, makeClient().client, () => {});
  t.after(() => reloaded.stop());
  assert.deepEqual(reloaded.integrations.servers.find((s) => s.id === connA).recordTypes, ["travel"]);
  assert.deepEqual(reloaded.integrations.servers.find((s) => s.id === connB).recordTypes, []);
  assert.deepEqual(reloaded.state.settings.sourceRecordTypes.composio.customcal, ["calendar"]);

  // Resetting to null returns to auto-detection.
  reloaded.setSourceRecordTypes("mcp", connA, null);
  assert.equal(reloaded.integrations.servers.find((s) => s.id === connA).recordTypes, undefined);

  // Link security: owner-only authorization and member redaction.
  const team = {
    members: [{ id: "m_avery", name: "Avery", groupId: "g_admin" }],
    groups: [{ id: "g_admin", name: "Admins", roleId: "r_admin" }],
    roles: [{ id: "r_admin", name: "Admin", perms: { mcp: ["view", "use", "create", "manage", "delete"], agents: ["view", "manage"], settings: ["view", "manage"] }, bots: "all" }],
    invites: [],
    requests: [],
    chats: {},
  };
  const member = { kind: "member", memberId: "m_avery", name: "Avery", groupId: "g_admin" };
  assert.equal(authorize({ kind: "owner" }, team, "setSourceRecordTypes", ["mcp", connA, ["calendar"]]), "");
  assert.notEqual(authorize(member, team, "setSourceRecordTypes", ["mcp", connA, ["calendar"]]), "");
  assert.notEqual(authorize(member, team, "saveMcpServer", [{ name: "X", type: "http", url: "https://x.test/mcp", recordTypes: ["calendar"] }]), "");

  const filtered = filterParts(
    {
      bots: [{ id: "pip", name: "Pip" }],
      mcp: [{ id: connA, name: "GatewayA", type: "http", enabled: true, recordTypes: ["travel"], inferredRecordTypes: ["calendar"] }],
      settings: { sourceRecordTypes: { composio: { customcal: ["calendar"] } } },
      proactive: {
        enabled: true,
        bots: {
          pip: {
            enabled: true,
            coverageGaps: [{ domain: "calendar", message: COVERAGE_GAP_MESSAGES.calendar, firstSeenAt: 1, lastSeenAt: 1, count: 1 }],
            people: { owner: { on: true, notify: true }, m_avery: { on: true, notify: true } },
          },
        },
      },
    },
    member,
    team,
  );
  assert.equal("recordTypes" in filtered.mcp[0], false, "mcp[].recordTypes redacted for team members");
  assert.equal("inferredRecordTypes" in filtered.mcp[0], false, "mcp[].inferredRecordTypes redacted for team members");
  assert.equal("sourceRecordTypes" in (filtered.settings ?? {}), false, "settings.sourceRecordTypes redacted for team members");
  assert.equal("coverageGaps" in (filtered.proactive?.bots?.pip ?? {}), false, "proactive coverageGaps redacted for team members");
});

test("sweep with no source that can verify a domain records a coverage gap once and clears it once a source is configured", async (t) => {
  const { ws, seen } = setup(t);
  enableProactive(ws, "pip");
  ws.memory.save("pip", "- Dentist appointment is at 2:00 PM on Thursday.");

  // No primary calendar source is configured on this host.
  seen.reply = async () =>
    JSON.stringify({
      candidates: [{
        method: "alert",
        title: "Dentist appointment starts at 2:00 PM on Thursday",
        why: "Your memory mentions a dentist appointment at 2:00 PM on Thursday.",
        next: "Check your calendar.",
        refs: [ws.proactive.view("pip") ? "memory-placeholder" : ""],
        timeSensitive: true,
      }],
    });

  // Wire actual memory evidence ID from the prompt.
  seen.reply = async (prompt) => {
    const match = /\[\{"id":"(memory-[^"]+)"/.exec(prompt);
    const ref = match[1];
    return JSON.stringify({
      candidates: [{
        method: "alert",
        title: "Dentist appointment starts at 2:00 PM on Thursday",
        why: "Your memory mentions a dentist appointment at 2:00 PM on Thursday.",
        next: "Check your calendar.",
        refs: [ref],
        timeSensitive: true,
      }],
    });
  };

  await tick(ws, "pip");
  const view1 = ws.proactive.view("pip");
  assert.equal(view1.coverageGaps?.length, 1, "records a coverage gap instead of a silent hold");
  assert.equal(view1.coverageGaps[0].domain, "calendar");
  assert.equal(view1.coverageGaps[0].message, "No calendar source that can confirm alerts");
  assert.equal(view1.coverageGaps[0].count, 1);
  assert.ok(
    ws.proactiveTraces("pip", { limit: 1 })[0].filters.some((f) => f.name === "coverage" && f.reason === "no_primary_source"),
    "trace records the coverage gap filter",
  );

  // A second sweep with the same missing domain updates count in place (still shown once, no duplicates).
  const gate = ws.proactive.gate("pip");
  gate.lastSweepAt = 0;
  gate.seen = {};
  await tick(ws, "pip");
  const view2 = ws.proactive.view("pip");
  assert.equal(view2.coverageGaps?.length, 1, "coverage gap is deduplicated to one entry per domain");
  assert.equal(view2.coverageGaps[0].count, 2);

  // Once the owner connects a primary-eligible calendar source, the coverage gap clears automatically.
  const calId = ws.integrations.saveServer({
    name: "CalServer",
    type: "http",
    url: "https://cal.internal.example/mcp",
    enabled: true,
  });
  const calSrv = ws.integrations.servers.find((s) => s.id === calId);
  ws.mcpApps.catalog.replace(ws.mcpApps.identity(calSrv), [
    { name: "list_events", annotations: { readOnlyHint: true }, inputSchema: {}, outputSchema: CALENDAR_OUTPUT_SCHEMA },
  ]);
  assert.equal(ws.proactive.view("pip").coverageGaps, undefined, "coverage gap clears once a calendar source is connected");
});

test("unverified candidates never produce a fact-free question; secondary leads name their source and limit only when no primary source covers the domain", () => {
  const secondaryFact = { id: "live-mail-1", kind: "live", key: "live-mail-1", tool: "mail_search", sourceRole: "secondary", sourceConnector: "mac_mail" };
  const unknownFact = { id: "live-web-1", kind: "live", key: "live-web-1", tool: "web_search", sourceRole: "unknown" };

  // 1) Unknown/web source with gentle_check or secondary_lead is dropped, never a fact-free question.
  for (const status of ["gentle_check", "secondary_lead", "unverified", "secondary_only"]) {
    const res = evaluateSuggestions(
      [{
        method: "alert",
        title: "Dentist appointment moved",
        why: "Found a mention online.",
        next: "Check your calendar.",
        refs: ["live-web-1"],
        timeSensitive: true,
        verification: { status, topic: "your dentist appointment" },
      }],
      [unknownFact],
    );
    assert.equal(res.winner, null, `unknown source with status=${status} is dropped`);
  }

  // 2) Fact-free confirmation question from secondary source is dropped.
  const factFree = evaluateSuggestions(
    [{
      method: "alert",
      title: "Could you confirm the current status of your prescription?",
      why: "This has not been confirmed against the primary source yet.",
      next: "Reply if you want me to check.",
      refs: ["live-mail-1"],
      timeSensitive: true,
      verification: { status: "secondary_lead" },
    }],
    [secondaryFact],
  );
  assert.equal(factFree.winner, null, "fact-free confirmation question is always dropped");

  // 3) Concrete secondary lead with no primary source for that domain delivers attributed lead naming source and limit.
  const lead = evaluateSuggestions(
    [{
      method: "alert",
      title: "Walgreens says your prescription is ready",
      why: "Walgreens sent a pickup notice for your prescription.",
      next: "Check Walgreens before driving over.",
      offer: { label: "Acknowledge", prompt: "Reply to Walgreens" },
      refs: ["live-mail-1"],
      timeSensitive: true,
      verification: { status: "secondary_lead" },
    }],
    [secondaryFact],
    undefined,
    [],
    { availablePrimaryDomains: new Set(["calendar"]) },
  );
  assert.ok(lead.winner);
  assert.equal(lead.winner.candidate.title, "From your inbox: Walgreens says your prescription is ready");
  assert.match(lead.winner.candidate.why, /Unconfirmed lead from your inbox; not verified against a primary source\./);
  assert.equal(lead.winner.offer, null);

  // 4) Secondary lead in a domain that DOES have a primary source configured is held so primary verification is required.
  const bypassed = evaluateSuggestions(
    [{
      method: "alert",
      title: "Dentist appointment moved to 4 PM",
      why: "An email says your dentist appointment moved to 4 PM.",
      next: "Check your calendar.",
      refs: ["live-mail-1"],
      timeSensitive: true,
      verification: { status: "secondary_lead" },
    }],
    [secondaryFact],
    undefined,
    [],
    { availablePrimaryDomains: new Set(["calendar"]) },
  );
  assert.equal(bypassed.winner, null, "secondary lead cannot bypass an available primary source for that domain");
  assert.equal(bypassed.candidates[0].reason, "missing_primary_evidence");

  // 5) Direct renderSecondaryLead never returns a fact-free question.
  assert.equal(renderSecondaryLead({ title: "Could you confirm whether it shipped?", why: "Not confirmed." }, [secondaryFact]), null);
});

test("Composio batch meta-tool allows fail-closed read-only actions in proactive sweeps and rejects write or nested actions", async (t) => {
  assert.equal(isReadOnlyBatchActionSlug("CUSTOMCAL_LIST_EVENTS"), true);
  assert.equal(isReadOnlyBatchActionSlug("CUSTOMCAL_EVENTS_LIST"), true);
  assert.equal(isReadOnlyBatchActionSlug("CUSTOMMAIL_FETCH_EMAILS"), true);
  assert.equal(isReadOnlyBatchActionSlug("CUSTOMCAL_CREATE_EVENT"), false);
  assert.equal(isReadOnlyBatchActionSlug("CUSTOMMAIL_SEND_EMAIL"), false);
  assert.equal(isReadOnlyBatchActionSlug("COMPOSIO_MULTI_EXECUTE_TOOL"), false);
  assert.equal(isReadOnlyBatchActionSlug("COMPOSIO_REMOTE_BASH_TOOL"), false);

  // Unlisted Composio toolkit classifies by capability without being in the static allowlist.
  const unlisted = classifyLiveSource("composio__CUSTOMCAL_EVENTS_LIST", {}, { kind: "composio", operation: "CUSTOMCAL_EVENTS_LIST", readOnly: true });
  assert.equal(unlisted.role, "primary");
  assert.deepEqual(unlisted.recordTypes, ["calendar"]);

  // Unlisted mail toolkit stays secondary.
  const unlistedMail = classifyLiveSource("composio__FASTMAIL_LIST_EMAILS", {}, { kind: "composio", operation: "FASTMAIL_LIST_EMAILS", readOnly: true });
  assert.equal(unlistedMail.role, "secondary");

  // prepare({ readOnly: true }) includes COMPOSIO_MULTI_EXECUTE_TOOL on configured Composio server,
  // and invoke() in a proactive run rejects mutating inner slugs while allowing read-only ones.
  const { ws } = setup(t);
  const compId = ws.integrations.saveServer({
    name: "composio",
    type: "http",
    url: "https://connect.composio.dev/mcp",
    enabled: true,
  });
  const compSrv = ws.integrations.servers.find((s) => s.id === compId);
  const compTools = [
    { name: "COMPOSIO_SEARCH_TOOLS", annotations: { readOnlyHint: true, destructiveHint: false }, inputSchema: {} },
    { name: "COMPOSIO_MULTI_EXECUTE_TOOL", annotations: { readOnlyHint: false, destructiveHint: true }, inputSchema: {} },
    { name: "COMPOSIO_MANAGE_CONNECTIONS", annotations: { readOnlyHint: false, destructiveHint: true }, inputSchema: {} },
  ];
  ws.mcpApps.catalog.replace(ws.mcpApps.identity(compSrv), compTools);
  const prepared = await ws.mcpApps.prepare(ws.bot("pip"), { readOnly: true });
  const names = (prepared.get("composio")?.tools ?? []).map((x) => x.name);
  assert.ok(names.includes("COMPOSIO_SEARCH_TOOLS"));
  assert.ok(names.includes("COMPOSIO_MULTI_EXECUTE_TOOL"), "trusted Composio batch tool is available for read-only sweeps");
  assert.ok(!names.includes("COMPOSIO_MANAGE_CONNECTIONS"), "connection management remains excluded from read-only sweeps");

  const bot = ws.bot("pip");
  const chat = ws.chat(ws.createChat("pip"));
  const proactiveRun = { id: "r-pro-batch", chatId: chat.id, proactive: true };
  ws.mcpApps.connected = async () => ({
    list: compTools,
    call: async (_name, args) => ({ content: [{ type: "text", text: JSON.stringify({ called: args.tools.map((x) => x.tool_slug) }) }] }),
  });

  // Write slug inside COMPOSIO_MULTI_EXECUTE_TOOL is rejected in proactive run.
  await assert.rejects(
    ws.mcpApps.invoke(
      { bot, chat, run: proactiveRun, task: { stopped: false } },
      compSrv,
      compTools[1],
      { tools: [{ tool_slug: "CUSTOMCAL_CREATE_EVENT", arguments: {} }] },
    ),
    /may change something/,
  );

  // Read-only slug inside COMPOSIO_MULTI_EXECUTE_TOOL succeeds without interactive approval.
  const ok = await ws.mcpApps.invoke(
    { bot, chat, run: proactiveRun, task: { stopped: false } },
    compSrv,
    compTools[1],
    { tools: [{ tool_slug: "CUSTOMCAL_LIST_EVENTS", arguments: {} }] },
  );
  assert.match(ok, /CUSTOMCAL_LIST_EVENTS/);

  // Connection inference helper ignores write/search/mail tools and infers from metadata.
  assert.deepEqual(
    inferConnectionRecordTypes([
      { name: "list_events", annotations: { readOnlyHint: true }, outputSchema: CALENDAR_OUTPUT_SCHEMA },
      { name: "search_events", annotations: { readOnlyHint: true }, outputSchema: CALENDAR_OUTPUT_SCHEMA },
      { name: "create_task", annotations: { readOnlyHint: false }, outputSchema: TASK_OUTPUT_SCHEMA },
      { name: "list_emails", annotations: { readOnlyHint: true } },
    ]),
    ["calendar"],
  );
  assert.equal(
    classifyToolCapability({ name: "get_status", annotations: { readOnlyHint: true }, outputSchema: { type: "string" } }).role,
    "unknown",
    "string-only outputSchema is never treated as a structured record read",
  );
});
