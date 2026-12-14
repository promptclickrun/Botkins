// Host provenance, connection overrides and model-confirmed coverage in proactive sweeps.
import assert from "node:assert/strict";
import { rmSync } from "node:fs";
import test from "node:test";
import { Workspace } from "./starter.mjs";
import { tempDir } from "./fake-copilot.mjs";
import { dispatch } from "../desktop/routines.mjs";
import { COVERAGE_GAP_MESSAGES } from "../desktop/source-record-types.mjs";
import { eligibleRead } from "../desktop/proactive-verifier.mjs";
import { stubVerifier } from "./fixtures/proactive-verdicts.mjs";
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

test("an explicit routine read scope excludes writes while the verifier judges the returned records independently", async (t) => {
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
  const { chat } = ws.proactive.routine("pip");
  ws.setRoutineToolScope(chat.id, "mcp", "read");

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

  // Catalog preserves the schema without predicting trust from tool names.
  ws.mcpApps.catalog.replace(ws.mcpApps.identity(srv), serverTools);
  const storedTools = ws.mcpApps.catalog.toolsFor(ws.mcpApps.identity(srv).id);
  assert.deepEqual(storedTools.find((x) => x.name === "list_events").outputSchema, CALENDAR_OUTPUT_SCHEMA);
  const pub = ws.integrations.publicServers().find((s) => s.id === srvId);
  assert.equal(pub.inferredRecordTypes, undefined);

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
  const cases = [
    { domain: "calendar", record: ["events", 0], quote: "Dentist checkup" },
    { domain: "task", record: ["tasks", 0], quote: "Renew vehicle tags" },
    { domain: "calendar", record: ["events", 0], role: "neither", quote: "Budget review" },
  ];
  const calls = stubVerifier(ws, () => cases[phase - 1]);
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
  assert.doesNotMatch(capturedPrompt, /Primary-eligible sources by domain/);
  assert.ok(!capturedOrder.includes("LocalHub__create_event") && !capturedOrder.includes("LocalHub__delete_task"));
  const { ctx, packet } = calls[0];
  assert.equal(ctx.pass.tools, "none");
  assert.deepEqual(ctx.model, ws.state.settings.upkeepModel);
  assert.equal(packet.evidence[0].connection, srvId);
  assert.equal(packet.evidence[0].operation, "list_events");
  assert.deepEqual(packet.evidence[0].annotations, serverTools[0].annotations);
  assert.deepEqual(packet.evidence[0].inputSchema, serverTools[0].inputSchema);
  assert.deepEqual(packet.evidence[0].outputSchema, serverTools[0].outputSchema);
  assert.doesNotMatch(JSON.stringify(packet), /LocalHub/);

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
  ws.setRoutineToolScope(chat.id, "mcp", "off");
  const tools = await ws.proactive.sourceTools(ws.bot("pip"), chat, { proactive: true }, {}, { person: "owner", sweep: true });
  assert.ok(!tools.some((tool) => tool.name.startsWith("LocalHub__")));
});

test("display-name spoof ('Google Calendar' on untrusted host) gets zero trust from the name", (t) => {
  const { ws } = setup(t);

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

  const spoofLookup = defs.find((d) => d.name === "Google_Calendar__lookup_text");
  const neutralLookup = defs.find((d) => d.name === "OpaqueBox__lookup_text");
  assert.equal(eligibleRead(pluginDef.sourceMeta), true, "a known operation may provide evidence without acquiring owner trust");
  assert.equal(pluginDef.sourceMeta.ownerRecordTypes, undefined);
  assert.equal(eligibleRead(spoofLookup.sourceMeta), true);
  assert.equal(eligibleRead(neutralLookup.sourceMeta), true);
  assert.equal(spoofLookup.sourceMeta.ownerRecordTypes, undefined);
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
  ws.setSourceRecordTypes("mac", "mail", []);
  assert.throws(() => ws.setSourceRecordTypes("mac", "unknown", ["task"]), /Invalid connection/);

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
  assert.deepEqual(defA.sourceMeta.ownerRecordTypes, ["travel"]);
  assert.deepEqual(defB.sourceMeta.ownerRecordTypes, []);

  // Persists across restart.
  const reloaded = new Workspace(dir, makeClient().client, () => {});
  t.after(() => reloaded.stop());
  assert.deepEqual(reloaded.integrations.servers.find((s) => s.id === connA).recordTypes, ["travel"]);
  assert.deepEqual(reloaded.integrations.servers.find((s) => s.id === connB).recordTypes, []);
  assert.deepEqual(reloaded.state.settings.sourceRecordTypes.composio.customcal, ["calendar"]);
  assert.deepEqual(reloaded.state.settings.sourceRecordTypes.mac.mail, []);
  reloaded.setSourceRecordTypes("mac", "mail", null);
  assert.deepEqual(reloaded.state.settings.sourceRecordTypes.mac, {});

  // Resetting to null returns the judgment to the verifier.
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
  stubVerifier(ws, () => ({ domain: "calendar", unsupported: "title" }));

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
        verification: { status: "verified", evidenceId: ref },
        deadlineAt: Date.now() + 3600000,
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
  assert.equal(ws.proactive.view("pip").coverageGaps[0].domain, "calendar", "a name alone cannot clear a gap");
  ws.setSourceRecordTypes("mcp", calId, ["calendar"]);
  assert.equal(ws.proactive.view("pip").coverageGaps, undefined, "an explicit owner trust decision clears the gap");
});

test("manual sweep can discover every rule source through deferred tools even just after a sweep", async (t) => {
  const { ws, seen } = setup(t);
  ws.setPreferences({ toolLoading: "deferred" });
  const instructions = "Check GMAIL_FETCH_EMAILS and GOOGLECALENDAR_EVENTS_LIST via composio for calendars A and B. Read Ledger balances.";
  enableProactive(ws, "pip", { instructions });
  const sources = [
    ["composio", "https://connect.composio.dev/mcp", ["COMPOSIO_SEARCH_TOOLS", "COMPOSIO_MULTI_EXECUTE_TOOL"]],
    ["Ledger", "https://ledger.invalid/mcp", ["balances"]],
  ];
  for (const [name, url, names] of sources) {
    const id = ws.integrations.saveServer({ name, type: "http", url, enabled: true });
    const server = ws.integrations.servers.find((s) => s.id === id);
    ws.mcpApps.catalog.replace(ws.mcpApps.identity(server), names.map((name) => ({ name, inputSchema: {} })));
  }
  ws.proactive.gate("pip", "owner").lastSweepAt = Date.now();
  const { chat, entry } = ws.proactive.routine("pip", "owner");
  const found = [];
  seen.reply = async (prompt, options) => {
    if (seen.prompts.length > 1) return "[SILENT]";
    const tools = new Map(options.tools.definitions.map((t) => [t.name, t]));
    for (const [server, , names] of sources) {
      for (const name of names) {
        const full = server + "__" + name;
        const result = await tools.get("tool_search")?.handler({ query: full });
        if (JSON.stringify(result ?? {}).includes(full)) found.push(full);
      }
    }
    if (process.env.DEBUG_SWEEP_FIXTURE) t.diagnostic(JSON.stringify({ offered: [...tools.keys()], found, prompt }));
    return '{"candidates":[]}';
  };
  await dispatch(ws, chat, entry, "manual");
  assert.deepEqual(found, sources.flatMap(([server, , names]) => names.map((name) => server + "__" + name)));
  assert.ok(seen.prompts[0].includes(instructions));
  assert.match(seen.prompts[0], /each source/);
  assert.match(seen.prompts[0], /tool_search/);
  assert.equal(seen.prompts.length, 2, "discovery alone gets one chance to read the actual sources");
  assert.match(seen.prompts[1], /no current source reads/);
});

test("scheduled sweep cites individual batch results with their actual source scopes and ordinary approvals", async (t) => {
  const { ws, seen } = setup(t);
  enableProactive(ws);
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
  ws.setSourceRecordTypes("composio", "googlecalendar", ["calendar"]);
  const slugs = ["GMAIL_FETCH_EMAILS", "GOOGLECALENDAR_EVENTS_LIST", "GMAIL_GET_MESSAGE"];
  const batch = { tools: slugs.map((tool_slug) => ({ tool_slug, arguments: {} })), sync_response_to_workbench: false };
  const approvals = [];
  const { chat } = ws.proactive.routine("pip");
  ws.state.settings.approval = "ask";
  ws.chat(ws.mainChat("pip")).approval = "all";
  const requests = [];
  ws.events.on("request", (view) => {
    requests.push(view);
    ws.interactions.respond(view.id, { action: "cancel" });
  });
  const permit = ws.interactions.permission.bind(ws.interactions);
  ws.interactions.permission = (chat, task, request) => { approvals.push(request.toolName); return permit(chat, task, request); };
  const upstream = { list: compTools, call: async (name, args) => {
    const data = name === compTools[0].name ? { tools: slugs } : { results: args.tools.map(({ tool_slug }, index) => ({
      tool_slug, index, response: { successful: true, data: index ? { events: [{ summary: "Costume fitting" }] } : { messages: [{ subject: "New pattern" }] } },
    })) };
    if (data.results) data.results[2].response = { successful: false, error: "not found" };
    return { content: [{ type: "text", text: JSON.stringify({ successful: true, data }) }] };
  }, close: async () => {} };
  ws.mcpApps.connected = async () => { ws.mcpApps.upstreams.set(compId, upstream); return upstream; };
  const calls = stubVerifier(ws, (c, i) => i ? { domain: "calendar", record: ["data", "events", 0], quote: "Costume fitting", priority: 91 }
    : { domain: "other", record: ["data", "messages", 0], quote: "New pattern" });
  seen.reply = async (_, options) => {
    const tools = new Map(options.tools.definitions.map((t) => [t.name, t]));
    for (const { name } of compTools) assert.ok(tools.has("composio__" + name), name);
    const search = await tools.get("composio__" + compTools[0].name).handler({ queries: [{ use_case: "Upcoming events and mail" }] });
    assert.match(search, /^live-/);
    const execute = tools.get("composio__" + compTools[1].name);
    const text = await execute.handler(batch);
    const refs = [...text.matchAll(/^(live-\w+) /gm)].map((m) => m[1]);
    assert.equal(new Set(refs).size, 2);
    assert.match(JSON.stringify(await execute.handler({ tools: [{ tool_slug: compTools[1].name }] })), /Nested/);
    return JSON.stringify({ candidates: refs.map((ref, i) => ({ method: "prepare", refs: [ref], title: i ? "Costume fitting" : "New pattern",
      why: i ? "Costume fitting" : "New pattern", next: "Check the details." })) });
  };
  await tick(ws);
  assert.deepEqual(approvals, [compTools[1].name]);
  assert.deepEqual(requests, [], "a sweep inherits Everything from the same person's Main chat");
  assert.equal(calls.length, 1, ws.state.runs[0].detail);
  const [mail, event] = calls[0].packet.evidence;
  assert.deepEqual([mail.primaryFor, event.primaryFor], [null, ["calendar"]]);
  assert.deepEqual([mail.operation, event.operation], slugs.slice(0, 2));
  assert.deepEqual(event.annotations, compTools[1].annotations);
  const trace = ws.proactiveTraces("pip", { limit: 1 })[0];
  assert.equal(trace.outcome, "alerted");
  assert.equal(trace.candidates[1].verification.evidenceId, event.id);
  assert.equal(trace.sources.filter((s) => s.tool === "composio__COMPOSIO_MULTI_EXECUTE_TOOL").length, 2);
  assert.ok(trace.sources.some((s) => s.tool === "composio__COMPOSIO_MULTI_EXECUTE_TOOL" && s.evidenceId === event.id));
  assert.doesNotMatch(JSON.stringify(trace), /Costume fitting|New pattern/);
  ws.setBackgroundSync("composio", "gmail", "deny");
  await assert.rejects(ws.mcpApps.invoke({ bot: ws.bot("pip"), chat, run: { proactive: true }, task: {} }, compSrv, compTools[1], batch), /denied for background sync/);
});
