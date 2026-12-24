// Runs a list of calls on a real JavaScript Workspace in a temporary folder and returns what each answered and
// what the state became, for tests/golden/workspace.json. tests/workspace.rs makes the same workspace and calls.
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "../../../../desktop/test/starter.mjs";
import { McpCatalog } from "../../../../desktop/desktop/mcp-tool-catalog.mjs";
import { proxyName } from "../../../../desktop/desktop/mcp-apps.mjs";
import { searchDeferredTools } from "../../../../desktop/desktop/tool-defer.mjs";

const fakeClient = {
  start: async () => {},
  stop: async () => {},
  listModels: async () => [],
  createSession: async () => ({ sendAndWait: async () => ({}), destroy: async () => {}, on: () => () => {} }),
};

/** What the workspace has, as a Rust test makes it: the tools, routines, Spaces and MCP servers. */
export const setup = {
  tools: [
    { name: "memory_read", family: "memory", description: "Read a memory by id, or list the most recent memories.", parameters: { type: "object", properties: { id: { type: "string" } } } },
    { name: "memory_write", family: "memory", description: "Write or update a memory about the person.", parameters: { type: "object", properties: { text: { type: "string" } }, required: ["text"] } },
    { name: "wiki_search", family: "wiki", description: "Search the wiki for pages matching text.", parameters: { type: "object", properties: { query: { type: "string" } } } },
    { name: "routine_create", family: "routines", description: "Create a routine that runs on a schedule.", parameters: { type: "object", properties: {} } },
    { name: "show_app", family: "apps", description: "Show an app in the chat.", parameters: { type: "object", properties: {} } },
    { name: "payment_pay", family: "payments", description: "Pay a merchant.", parameters: { type: "object", properties: {} } },
    { name: "phone_calendar_events", family: "phone", description: "Read calendar events from the phone.", parameters: { type: "object", properties: {} } },
    { name: "imessage_send", family: "mac", description: "Send an iMessage.", parameters: { type: "object", properties: {} } },
    { name: "linear__list_issues", family: "mcp:linear", description: "List issues in Linear for a team", parameters: { type: "object", properties: {} } },
    { name: "composio__GMAIL_FETCH_EMAILS", family: "composio", description: "Fetch emails from Gmail", parameters: { type: "object", properties: {} } },
  ],
  chats: [
    { id: "rc1", botId: "pip", title: "Daily digest", messages: [], schedules: [{ id: "sch1", routine: true, name: "Daily", enabled: true }] },
    { id: "rc2", botId: "scout", title: "Weekly", messages: [], schedules: [{ id: "sch2", routine: true, name: "", enabled: false }] },
    { id: "plain", botId: "pip", title: "Chat", messages: [] },
  ],
  spaces: [
    { id: "sp1", name: "Today", builtin: "today" },
    { id: "sp2", name: "Home" },
  ],
  mcpServers: [
    { id: "srv1", name: "Linear", enabled: true },
    { id: "srv2", name: "Composio", enabled: true, config: { url: "https://connect.composio.dev/mcp" } },
    { id: "srv3", name: "Quiet Server", enabled: false },
  ],
};

const timeKey = /(At|^lastUsed|^time)$/;
/** Times are the clock's, not the workspace's: any positive one is 1. */
const settle = (value, key = "") => {
  if (Array.isArray(value)) return value.map((item) => settle(item));
  if (value && typeof value === "object") return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, settle(v, k)]));
  if (typeof value === "number" && value > 0 && timeKey.test(key)) return 1;
  return value;
};

/** [call, args…]: the handlers of runtime.mjs, and "@name" for what a feature of the host calls on the workspace. */
export const steps = [
  ["botTools", "pip"],
  ["botTools", "nobody"],
  ["botTools", ""],
  ["setBotToolPolicy", "pip", "memory_read", "always"],
  ["setBotToolPolicy", "pip", "memory", "off"],
  ["setBotToolPolicy", "pip", "memory_write", "deferred", {}],
  ["setBotToolPolicy", "pip", "wiki_search", "off", { scope: "tool" }],
  ["setBotToolPolicy", "pip", "wiki", "always", { scope: "family" }],
  ["setBotToolPolicy", "pip", "mcp:linear", "off"],
  ["setBotToolPolicy", "pip", "Linear", "deferred"],
  ["setBotToolPolicy", "pip", "composio", "off"],
  ["setBotToolPolicy", "pip", "  ", "off"],
  ["setBotToolPolicy", "pip", null, "off"],
  ["setBotToolPolicy", "pip", "memory_read", "sometimes"],
  ["setBotToolPolicy", "pip", "no_such_tool", "off"],
  ["setBotToolPolicy", "pip", "no_such_tool", "off", { scope: "tool" }],
  ["setBotToolPolicy", "pip", "no such tool!", "off", { scope: "tool" }],
  ["setBotToolPolicy", "pip", "nofamily", "off", { scope: "family" }],
  ["setBotToolPolicy", "nobody", "memory", "off"],
  ["setBotToolPolicy", "scout", "payments", "always"],
  ["setBotToolPolicy", "scout", "payment_pay", "default"],
  ["setBotToolPolicy", "scout", "payments", null],
  ["setBotToolPolicy", "pip", "memory", "default"],
  ["botTools", "pip"],
  ["botTools", "scout"],
  ["@usage", "pip", "memory_read", 1000],
  ["@usage", "pip", "memory_read", 2000],
  ["@usage", "pip", "wiki_search", 3000],
  ["@usage", "pip", "", 3000],
  ["@usage", "", "wiki_search", 3000],
  ["botTools", "pip"],
  ["hostToolPolicy"],
  ["hostToolPolicy", "payments"],
  ["hostToolPolicy", "mcp:linear"],
  ["hostToolPolicy", "Linear"],
  ["hostToolPolicy", "Quiet Server"],
  ["hostToolPolicy", "nonsense"],
  ["setHostToolPolicy", "payments", "always"],
  ["setHostToolPolicy", "payments", "default"],
  ["setHostToolPolicy", "payments", "maybe"],
  ["setHostToolPolicy", "Linear", "off"],
  ["setHostToolPolicy", "memory", "deferred"],
  ["setHostToolPolicy", "memory", null],
  ["setHostToolPolicy", "", "off"],
  ["setHostToolPolicy", "nonsense", "off"],
  ["@link_connected"],
  ["hostToolPolicy", "payments"],
  ["@link_connected"],
  ["@link_disconnected"],
  ["hostToolPolicy", "payments"],
  ["setHostToolPolicy", "payments", "always"],
  ["@link_connected"],
  ["@link_disconnected"],
  ["hostToolPolicy", "payments"],
  ["setHostToolPolicy", "payments", null],
  ["permissionsOverview"],
  ["routineToolScopes"],
  ["routineToolScopes", "rc1"],
  ["routineToolScopes", "sch1"],
  ["routineToolScopes", "plain"],
  ["routineToolScopes", "ghost"],
  ["setRoutineToolScope", "rc1", "mac_mail", "off"],
  ["setRoutineToolScope", "sch1", "composio:Gmail", "read"],
  ["setRoutineToolScope", "rc1", "memory", "write"],
  ["setRoutineToolScope", "rc1", "Linear", "read"],
  ["setRoutineToolScope", "rc1", "phone_calendar", "off"],
  ["setRoutineToolScope", "rc1", "nonsense", "off"],
  ["setRoutineToolScope", "rc1", "memory", "admin"],
  ["setRoutineToolScope", "", "memory", "off"],
  ["setRoutineToolScope", "ghost", "memory", "off"],
  ["setRoutineToolScope", "rc2", "wiki", "off"],
  ["setRoutineToolScope", "rc2", "wiki", "inherit"],
  ["setRoutineToolScope", "rc1", "mac_mail", null],
  ["setRoutineToolScope", "rc1", "mac_mail", "default"],
  ["routineToolScopes"],
  ["permissionsOverview"],
  ["spaceToolScopes"],
  ["spaceToolScopes", "sp1"],
  ["spaceToolScopes", "ghost"],
  ["setSpaceToolScope", "sp1", "composio", "off"],
  ["setSpaceToolScope", "sp2", "phone_health", "read"],
  ["setSpaceToolScope", "sp2", "payments", "write"],
  ["setSpaceToolScope", "sp2", "mcp", "read"],
  ["setSpaceToolScope", "sp2", "nonsense", "off"],
  ["setSpaceToolScope", "sp2", "memory", "bad"],
  ["setSpaceToolScope", "", "memory", "off"],
  ["setSpaceToolScope", "ghost", "memory", "off"],
  ["setSpaceToolScope", "sp1", "composio", "inherit"],
  ["spaceToolScopes"],
  ["permissionsOverview"],
  ["setBackgroundSync", "mac", "mail", "deny"],
  ["setBackgroundSync", "mac", "imessage", "allow"],
  ["setBackgroundSync", "mac", "sms", "deny"],
  ["setBackgroundSync", "mac", "mail", "maybe"],
  ["setBackgroundSync", "mac", "mail", null],
  ["setBackgroundSync", "composio", "Gmail", "deny"],
  ["setBackgroundSync", "composio", "a b", "deny"],
  ["setBackgroundSync", "composio", "", "deny"],
  ["setBackgroundSync", "mcp", "srv1", "deny"],
  ["setBackgroundSync", "mcp", "srv1", null],
  ["setBackgroundSync", "mcp", "ghost", "deny"],
  ["setBackgroundSync", "mcp", "", "deny"],
  ["setBackgroundSync", "other", "x", "deny"],
  ["setBackgroundSync", { kind: "mac", source: "mail", value: "deny" }],
  ["setBackgroundSync", { kind: "composio", slug: "slack", setting: "deny" }],
  ["setBackgroundSync", { kind: " MCP ", id: " srv2 ", setting: "deny" }],
  ["setBackgroundSync", null, "x", "deny"],
  ["setSourceRecordTypes", "composio", "gmail", ["message", "thread"]],
  ["setSourceRecordTypes", "composio", "gmail", null],
  ["setSourceRecordTypes", "composio", "gmail", "auto"],
  ["setSourceRecordTypes", "composio", "slack", ["x", "x", " y "]],
  ["setSourceRecordTypes", "composio", "slack", "bad"],
  ["setSourceRecordTypes", "composio", "slack", [""]],
  ["setSourceRecordTypes", "composio", "", ["x"]],
  ["setSourceRecordTypes", "mac", "mail", ["inbox"]],
  ["setSourceRecordTypes", "mac", "sms", ["inbox"]],
  ["setSourceRecordTypes", "mcp", "srv1", ["issues"]],
  ["setSourceRecordTypes", "mcp", "srv1", null],
  ["setSourceRecordTypes", "mcp", "ghost", ["x"]],
  ["setSourceRecordTypes", "mcp", "", ["x"]],
  ["setSourceRecordTypes", "other", "x", ["x"]],
  ["setSourceRecordTypes", { kind: "composio", id: "notion", recordTypes: ["page"] }],
  ["setSourceRecordTypes", { kind: "mac", slug: "mail", value: ["a"] }],
  ["@copy_bot", "pip", "pip2"],
  ["@copy_bot", "", "pip3"],
  ["@copy_bot", "ghost", "pip4"],
  ["@delete_bot", "pip"],
  ["@delete_bot", ""],
  ["@clear_space", "sp2"],
  ["@clear_routines", "rc1", "sch1", " "],
  ["routineToolScopes"],
  ["spaceToolScopes"],
];

const listed = (names) => names.map((name) => ({ name, description: `Does ${name} things`, inputSchema: { type: "object", properties: { id: { type: "string", description: "The " + name + " id" } } } }));
const A = { id: "a", key: "k1", name: "Server A", family: "mcp:server_a" };
const A2 = { id: "a", key: "k2", name: "Server A", family: "mcp:server_a" };
const B = { id: "plugin-mcp:p:x", key: "kb", name: "Plugin X", family: "mcp:plugin_x" };
/** What the MCP tool catalog is asked, in order: [call, …arguments]. */
export const mcpSteps = [
  ["replace", A, listed(["list_issues", "create_issue", "list_issues", ""]), 1000],
  ["replace", B, listed(["x"]), 2000],
  ["replace", B, [], 2500],
  ["failed", A, "mcp_unreachable", "connect  refused\n  at host", 3000],
  ["failed", A, "mcp_timeout", "x".repeat(300), 4000],
  ["failed", A2, "mcp_auth", "needs sign in", 5000],
  ["failed", A, "mcp_protocol", "bad argument", 6000],
  ["failed", A, "mcp_tool_missing", "gone", 6500],
  ["ok", A, 7000],
  ["ok", A, 7100],
  ["ok", A, 70000],
  ["failed", A, "mcp_unreachable", "again", 80000],
  ["dropTool", A2, "create_issue"],
  ["dropTool", A, "create_issue"],
  ["dropTool", A, "nothing"],
  ["replace", A2, listed(["only"]), 90000],
  ["reload"],
  ["failed", { id: "new", key: "kn", name: "New", family: "mcp:new" }, "mcp_unreachable", "never listed", 91000],
  ["reload"],
  ["remove", "a"],
  ["removePrefix", "plugin-mcp:"],
  ["remove", "ghost"],
  ["reload"],
];

/** The catalog's answers after each step; times are the steps' own. */
export function runMcp(ws) {
  const make = () => new McpCatalog({ store: ws.sqlite, proxy: proxyName, now: () => 99_000, random: () => 0.5 });
  let catalog = make();
  const look = (at) => {
    const ids = [...catalog.ids(), "ghost"];
    return {
      ids: catalog.ids(),
      servers: Object.fromEntries(
        ids.map((id) => [id, { tools: catalog.toolsFor(id), has: catalog.has(id), state: catalog.state(id), stale: catalog.stale(id, "k1"), old: catalog.old(id, at + 90_000_000), backingOff: catalog.backingOff({ id, key: "k1" }, at) }]),
      ),
    };
  };
  const answers = mcpSteps.map(([name, ...args]) => {
    const at = typeof args.at(-1) === "number" ? args.at(-1) : 0;
    if (name === "reload") catalog = make();
    else if (name === "replace") catalog.replace(args[0], args[1], args[2]);
    else if (name === "failed") catalog.failed(args[0], args[1], args[2], args[3]);
    else if (name === "ok") catalog.ok(args[0], args[1]);
    else catalog[name](...args);
    return JSON.parse(JSON.stringify(look(at)));
  });
  return { steps: mcpSteps, answers };
}

export const ftsQueries = [
  ["memory", null], ["routine schedule", null], ["gmail emails", null], ["issues linear", "mcp:linear"], ["mail", null], ["send", null], ["wiki", null], ["pay", null], ["mem*", null], ["read", null], ["memory_read", null],
  ["Memory", null], ["a-b", null], ["x OR y", null], ["NEAR(memory read)", null], ["\"quoted\"", null], ["the", null], ["fetch", "composio"], ["*", "memory"], ["", null], ["日本語", null], ["person", null], ["id string", null],
];

/** What the catalog's full-text search finds for each query among the setup's tools. */
export function runFts(ws) {
  return ftsQueries.map(([query, family]) =>
    JSON.parse(JSON.stringify(searchDeferredTools({ sqlite: ws.sqlite, deferredTools: structuredClone(setup.tools), usageCounts: { wiki_read: 3, memory_write: { count: 2 } }, query, family, limit: 8 }))),
  );
}

const calls = (ws) => ({
  botTools: (id) => ws.botTools(id),
  setBotToolPolicy: (id, target, setting, options) => ws.setBotToolPolicy(id, target, setting, options ?? {}),
  hostToolPolicy: (family) => (family ? ws.hostToolPolicyForFamily(family) : ws.getHostToolPolicy()),
  setHostToolPolicy: (family, setting) => ws.setHostToolPolicy(family, setting),
  permissionsOverview: () => ws.permissionsOverview(),
  routineToolScopes: (id) => ws.routineToolScopes(id ?? null),
  setRoutineToolScope: (id, target, level) => ws.setRoutineToolScope(id, target, level),
  spaceToolScopes: (id) => ws.spaceToolScopes(id ?? null),
  setSpaceToolScope: (id, target, level) => ws.setSpaceToolScope(id, target, level),
  setBackgroundSync: (kind, target, setting) => ws.setBackgroundSync(kind, target, setting),
  setSourceRecordTypes: (kind, target, types) => ws.setSourceRecordTypes(kind, target, types),
  "@usage": (bot, tool, at) => ws.recordToolUsage(bot, tool, at),
  "@link_connected": () => ws.onLinkWalletConnected(),
  "@link_disconnected": () => ws.onLinkWalletDisconnected(),
  "@copy_bot": (from, to) => ws.copyBotToolPolicies(from, to),
  "@delete_bot": (id) => ws.deleteBotToolPolicies(id),
  "@clear_space": (id) => ws.clearSpaceToolScopes(id),
  "@clear_routines": (...ids) => ws.clearRoutineToolScopes(...ids),
});

/** The answers of every step and the state at the end. */
export function run() {
  const dir = mkdtempSync(join(tmpdir(), "bk-tools-golden-"));
  const ws = new Workspace(dir, () => fakeClient, () => {});
  try {
    ws.state.chats.push(...structuredClone(setup.chats));
    ws.state.spaces = structuredClone(setup.spaces);
    ws.state.mcpServers = structuredClone(setup.mcpServers);
    ws.collectLiveToolDefinitions = () => structuredClone(setup.tools);
    ws.rebuildToolCatalog({ version: "1.0.0", now: 1 });
    const table = calls(ws);
    // A long answer is kept whole the first time a call gives one and as a digest of its text after that,
    // unless FULL is set (to see what differs).
    const whole = new Set();
    const answers = steps.map(([name, ...args]) => {
      try {
        const ok = settle(JSON.parse(JSON.stringify(table[name](...args) ?? null)));
        const text = JSON.stringify(ok);
        if (process.env.FULL || text.length < 1500) return { ok };
        if (!whole.has(name)) {
          whole.add(name);
          return { ok };
        }
        return { digest: createHash("sha256").update(text).digest("hex") };
      } catch (error) {
        return { err: String(error?.message ?? error) };
      }
    });
    const final = settle(
      JSON.parse(
        JSON.stringify({
          toolPolicies: ws.state.toolPolicies ?? null,
          hostToolPolicy: ws.state.hostToolPolicy ?? null,
          backgroundSync: ws.state.settings.backgroundSync ?? null,
          sourceRecordTypes: ws.state.settings.sourceRecordTypes ?? null,
          servers: ws.state.mcpServers.map(({ id, backgroundSync, recordTypes }) => ({ id, backgroundSync: backgroundSync ?? null, recordTypes: recordTypes ?? null })),
          usage: { pip: ws.getToolUsage("pip"), pip2: ws.getToolUsage("pip2") },
          catalog: ws.toolCatalogEntries().map((entry) => ({ name: entry.name, family: entry.family, short_description: entry.short_description, hash: entry.hash })),
          botPolicies: Object.fromEntries(["pip", "pip2", "scout"].map((id) => [id, ws.getBotToolPolicy(id)])),
        }),
      ),
    );
    return { steps, answers, final, mcp: runMcp(ws), fts: runFts(ws) };
  } finally {
    try {
      ws.sqlite?.close?.();
    } catch {}
    rmSync(dir, { recursive: true, force: true });
  }
}
