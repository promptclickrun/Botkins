// Per-connector Background Sync ("background-sync-v1"): persistence across restart, zero behavior change
// when unset, code enforcement in proactive sweeps, unattended routines, panel refreshes, upkeep passes,
// and Composio direct + meta-tools, plus owner-only security invariants.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Workspace } from "./starter.mjs";
import { MacTools } from "../desktop/mactools.mjs";
import {
  allowBackgroundServer,
  composioMetaToolDeniedSlugs,
  composioToolBlockedInBackground,
  deniedComposioToolkits,
  filterComposioSearchResult,
  isBackgroundTurn,
  isComposioToolkitAllowedInBackground,
  isMacSourceAllowedInBackground,
  isMcpServerAllowedInBackground,
  prepareUpkeepTools,
} from "../desktop/background-sync.mjs";
import { REMOTE_METHODS } from "../desktop/link/methods.mjs";
import { authorize, defaultTeam, filterParts } from "../desktop/link/team.mjs";

function makeWorkspace(t, { dir = mkdtempSync(join(tmpdir(), "botkins-bgsync-")), team = null } = {}) {
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const seen = { sessionOptions: [] };
  const handlers = new Set();
  const session = {
    on: (h) => (handlers.add(h), () => handlers.delete(h)),
    disconnect: async () => {},
    abort: async () => {},
    send: async () => "m1",
  };
  const client = async () => ({
    createSession: async (options) => {
      seen.sessionOptions.push(options);
      return session;
    },
    resumeSession: async (_id, options) => {
      seen.sessionOptions.push(options);
      return session;
    },
    deleteSession: async () => {},
  });
  const ws = new Workspace(dir, client, () => {}, { team: () => team });
  return { ws, dir, seen };
}

function makeTeam() {
  const base = defaultTeam();
  return {
    ...base,
    name: "Studio",
    roles: [
      ...base.roles,
      {
        id: "r_mgr",
        name: "Manager",
        perms: { agents: ["view", "chat", "manage"], today: ["view", "use"], skills: ["read"], mcp: ["view", "manage"], plugins: ["view"], settings: ["view", "manage"] },
        bots: ["pip"],
      },
    ],
    groups: [...base.groups, { id: "g_mgr", name: "Managers", roleId: "r_mgr" }],
    members: [{ id: "m_avery", name: "Avery", groupId: "g_mgr", joinedAt: 1, deviceIds: [] }],
  };
}

function fakeServer(overrides = {}) {
  return {
    id: overrides.id ?? "srv-1",
    name: overrides.name ?? "Notes",
    type: overrides.type ?? "http",
    url: overrides.url ?? "https://example.test/mcp",
    enabled: overrides.enabled ?? true,
    ...overrides,
  };
}

test("backgroundSync persists across restart for MCP servers, Mac sources, and Composio slugs while preserving sibling keys", (t) => {
  const dir = mkdtempSync(join(tmpdir(), "botkins-bgsync-persist-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const { ws } = makeWorkspace(t, { dir });

  const mcpId = ws.integrations.saveServer({
    name: "Calendar",
    type: "http",
    url: "https://calendar.example/mcp",
    enabled: true,
  });
  const savedBefore = ws.integrations.servers.find((s) => s.id === mcpId);
  assert.equal(savedBefore.backgroundSync, undefined, "unset by default");
  assert.equal(isMcpServerAllowedInBackground(savedBefore), true);

  assert.deepEqual(ws.setBackgroundSync("mcp", mcpId, "deny"), { kind: "mcp", id: mcpId, setting: "deny" });
  assert.equal(ws.setBackgroundSync("mac", "imessage", "deny").setting, "deny");
  assert.equal(ws.setBackgroundSync("mac", "mail", "deny").setting, "deny");
  assert.equal(ws.setBackgroundSync("composio", "Gmail", "deny").setting, "deny");
  assert.equal(ws.setBackgroundSync("composio", "Slack", "deny").setting, "deny");

  // Toggling one sibling back to allow must preserve other denied entries.
  assert.equal(ws.setBackgroundSync("mac", "mail", "allow").setting, "allow");
  assert.equal(ws.setBackgroundSync("composio", "slack", "allow").setting, "allow");

  // Reload workspace from disk.
  const reloaded = new Workspace(dir, async () => ({}), () => {}, { team: () => null });
  const reloadedMcp = reloaded.integrations.servers.find((s) => s.id === mcpId);
  assert.equal(reloadedMcp.backgroundSync, "deny");
  assert.equal(isMcpServerAllowedInBackground(reloadedMcp), false);
  assert.equal(isMacSourceAllowedInBackground(reloaded.state.settings, "imessage"), false);
  assert.equal(isMacSourceAllowedInBackground(reloaded.state.settings, "mail"), true);
  assert.deepEqual([...deniedComposioToolkits(reloaded.state.settings)], ["gmail"]);
});

test("proactive sourceTools, unattended routines, and upkeep runner enforce backgroundSync in code while interactive chats stay allowed", async (t) => {
  const { ws, seen } = makeWorkspace(t);
  ws.mac = new MacTools(ws, { platform: "darwin" });
  ws.state.settings.macTools = { imessage: "read", mail: "read" };

  const notesId = ws.integrations.saveServer({ name: "Notes", type: "http", url: "https://notes.example/mcp", enabled: true });
  const bankId = ws.integrations.saveServer({ name: "Bank", type: "http", url: "https://bank.example/mcp", enabled: true });
  const compId = ws.integrations.saveServer({ name: "Composio", type: "http", url: "https://backend.composio.dev/v3/mcp", enabled: true });
  const notes = ws.integrations.servers.find((s) => s.id === notesId);
  const bank = ws.integrations.servers.find((s) => s.id === bankId);
  const composio = ws.integrations.servers.find((s) => s.id === compId);

  const routedByServer = new Map([
    [notes.id, { server: notes, tools: [{ name: "list_notes", description: "List notes", annotations: { readOnlyHint: true } }] }],
    [bank.id, { server: bank, tools: [{ name: "get_balance", description: "Balance", annotations: { readOnlyHint: true } }] }],
    [
      composio.id,
      {
        server: composio,
        tools: [
          { name: "GMAIL_FETCH_EMAILS", description: "Fetch Gmail", annotations: { readOnlyHint: true } },
          { name: "SLACK_LIST_MESSAGES", description: "List Slack", annotations: { readOnlyHint: true } },
          { name: "COMPOSIO_SEARCH_TOOLS", description: "Search tools", annotations: { readOnlyHint: true } },
        ],
      },
    ],
  ]);
  ws.mcpApps.prepare = async (_bot, { allowServer } = {}) => {
    const out = new Map();
    for (const [id, entry] of routedByServer) {
      const server = ws.integrations.servers.find((s) => s.id === id) ?? entry.server;
      if (allowServer && !allowServer(server)) continue;
      out.set(id, { ...entry, server });
    }
    return out;
  };

  const bot = ws.bot("pip");
  ws.proactive.setBot("pip", { enabled: true, setUp: true, people: { owner: { on: true } }, sweepHours: 1 });
  const proactiveChat = ws.proactive.routine("pip", "owner").chat;
  const chatId = ws.createChat("pip");
  const chat = ws.chat(chatId);
  const interactiveRun = { id: "r-int", chatId };
  const proactiveRun = { id: "r-pro", chatId: proactiveChat.id, proactive: true };
  const routineRun = { id: "r-rt", chatId, scheduleId: 7 };
  const panelRun = { id: "r-pan", chatId, panelId: "p1" };
  const task = { stopped: false };
  const sweepCheck = { sweep: true, person: "owner" };

  // When backgroundSync is unset, all tools are present in proactive sweeps and upkeep passes.
  const unsetProactive = (await ws.proactive.sourceTools(bot, proactiveChat, proactiveRun, task, sweepCheck)).map((tool) => tool.name);
  assert.ok(unsetProactive.includes("Notes__list_notes"));
  assert.ok(unsetProactive.includes("Bank__get_balance"));
  assert.ok(unsetProactive.includes("Composio__GMAIL_FETCH_EMAILS"));
  assert.ok(unsetProactive.includes("Composio__SLACK_LIST_MESSAGES"));
  assert.ok(unsetProactive.some((n) => n.startsWith("imessage_")));
  assert.ok(unsetProactive.some((n) => n.startsWith("mail_")));

  // Now deny Bank MCP, iMessage Mac source, and Gmail Composio toolkit.
  ws.setBackgroundSync("mcp", bankId, "deny");
  ws.setBackgroundSync("mac", "imessage", "deny");
  ws.setBackgroundSync("composio", "gmail", "deny");

  // 1. Interactive chat still exposes all connectors (Bank, iMessage, Gmail).
  const interactiveMcp = ws.mcpApps.tools(bot, chat, interactiveRun, task, routedByServer).map((tool) => tool.name);
  const interactiveMac = ws.mac.tools(bot, chat, interactiveRun, task).map((tool) => tool.name);
  assert.ok(interactiveMcp.includes("Bank__get_balance"));
  assert.ok(interactiveMcp.includes("Composio__GMAIL_FETCH_EMAILS"));
  assert.ok(interactiveMac.some((n) => n.startsWith("imessage_")));
  assert.ok(interactiveMac.some((n) => n.startsWith("mail_")));
  assert.equal(ws.mcpApps.blocked(bot, chat, interactiveRun, task, bank, { name: "get_balance" }), "");

  // 2. Proactive sweep sourceTools excludes Bank, iMessage, and Gmail, while keeping Notes, Mail, and Slack.
  const sweepTools = (await ws.proactive.sourceTools(bot, proactiveChat, proactiveRun, task, sweepCheck)).map((tool) => tool.name);
  assert.ok(sweepTools.includes("Notes__list_notes"));
  assert.ok(!sweepTools.includes("Bank__get_balance"), "denied MCP server excluded from proactive sweep");
  assert.ok(!sweepTools.includes("Composio__GMAIL_FETCH_EMAILS"), "denied Composio toolkit excluded from proactive sweep");
  assert.ok(sweepTools.includes("Composio__SLACK_LIST_MESSAGES"), "allowed Composio toolkit kept");
  assert.ok(!sweepTools.some((n) => n.startsWith("imessage_")), "denied Mac source excluded from proactive sweep");
  assert.ok(sweepTools.some((n) => n.startsWith("mail_")), "allowed Mac source kept");

  // 3. Unattended routines and panel refreshes exclude denied connectors via mcpApps.tools(), blocked(), and mac.tools().
  for (const bgRun of [routineRun, panelRun]) {
    assert.equal(isBackgroundTurn(chat, bgRun), true);
    const bgMcp = ws.mcpApps.tools(bot, chat, bgRun, task, routedByServer).map((tool) => tool.name);
    const bgMac = ws.mac.tools(bot, chat, bgRun, task).map((tool) => tool.name);
    assert.ok(!bgMcp.includes("Bank__get_balance"));
    assert.ok(!bgMcp.includes("Composio__GMAIL_FETCH_EMAILS"));
    assert.ok(bgMcp.includes("Notes__list_notes"));
    assert.ok(bgMcp.includes("Composio__SLACK_LIST_MESSAGES"));
    assert.ok(!bgMac.some((n) => n.startsWith("imessage_")));
    assert.ok(bgMac.some((n) => n.startsWith("mail_")));
    assert.match(ws.mcpApps.blocked(bot, chat, bgRun, task, bank, { name: "get_balance" }), /denied for background sync/);
    assert.match(ws.mcpApps.blocked(bot, chat, bgRun, task, composio, { name: "GMAIL_FETCH_EMAILS" }), /denied for background sync/);
  }

  // 4. Shared upkeep runner helper (Continuity 9 and 10 read-only passes) enforces the same rules.
  const upkeepTools = (await prepareUpkeepTools(ws, bot, chat, { id: "r-upkeep" }, task)).map((tool) => tool.name);
  assert.ok(upkeepTools.includes("Notes__list_notes"));
  assert.ok(!upkeepTools.includes("Bank__get_balance"));
  assert.ok(!upkeepTools.includes("Composio__GMAIL_FETCH_EMAILS"));
  assert.ok(upkeepTools.includes("Composio__SLACK_LIST_MESSAGES"));
  assert.ok(!upkeepTools.some((n) => n.startsWith("imessage_")));
  assert.ok(upkeepTools.some((n) => n.startsWith("mail_")));

  // 5. openSession() excludes denied direct ownServers on unattended routine turns (including Composio fallback
  // when any Composio toolkit is denied) while keeping them in interactive chats.
  ws.state.settings.toolLoading = "always";
  ws.mcpApps.prepare = async () => new Map();
  ws.state.runs.push({ id: "r-rt-open", chatId, scheduleId: 7, status: "Running", time: Date.now() });
  await ws.openSession(chat, bot, ws.state.runs.at(-1), { stopped: false });
  const bgServers = seen.sessionOptions.at(-1)?.mcp?.servers ?? {};
  assert.ok("Notes" in bgServers, "allowed MCP server passed to unattended routine harness");
  assert.ok(!("Bank" in bgServers), "denied MCP server excluded from unattended routine ownServers");
  assert.ok(!("Composio" in bgServers), "Composio excluded from direct ownServers fallback when any toolkit is denied");

  const intChat = ws.chat(ws.createChat("pip"));
  ws.state.runs.push({ id: "r-int-open", chatId: intChat.id, status: "Running", time: Date.now() });
  await ws.openSession(intChat, bot, ws.state.runs.at(-1), { stopped: false });
  const intServers = seen.sessionOptions.at(-1)?.mcp?.servers ?? {};
  assert.ok("Notes" in intServers && "Bank" in intServers && "Composio" in intServers, "interactive chat keeps all servers");
});

test("Composio meta-tool guard rejects denied slugs in background invoke, filters search output, and honors server-wide deny", async (t) => {
  const { ws } = makeWorkspace(t);
  const compId = ws.integrations.saveServer({ name: "Composio", type: "http", url: "https://backend.composio.dev/v3/mcp", enabled: true });
  const composio = ws.integrations.servers.find((s) => s.id === compId);
  ws.setBackgroundSync("composio", "gmail", "deny");

  assert.equal(composioToolBlockedInBackground(ws.state.settings, "GMAIL_LIST_THREADS"), "gmail");
  assert.equal(composioToolBlockedInBackground(ws.state.settings, "SLACK_LIST_CHANNELS"), "");
  assert.deepEqual(
    composioMetaToolDeniedSlugs(ws.state.settings, "COMPOSIO_MULTI_EXECUTE_TOOL", {
      tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", arguments: {} }, { tool_slug: "SLACK_LIST_MESSAGES", arguments: {} }],
    }),
    ["gmail"],
  );
  assert.deepEqual(
    composioMetaToolDeniedSlugs(ws.state.settings, "COMPOSIO_SEARCH_TOOLS", { toolkits: ["gmail"] }),
    ["gmail"],
  );
  assert.deepEqual(
    composioMetaToolDeniedSlugs(ws.state.settings, "COMPOSIO_MANAGE_CONNECTIONS", { toolkits: ["gmail"] }),
    ["gmail"],
  );
  assert.deepEqual(
    composioMetaToolDeniedSlugs(ws.state.settings, "COMPOSIO_MULTI_EXECUTE_TOOL", {
      tools: [{ tool_slug: "SLACK_LIST_MESSAGES", arguments: {} }],
    }),
    [],
  );

  // invoke() rejects Composio meta-tools referencing a denied toolkit during proactive/routine/upkeep runs.
  const bot = ws.bot("pip");
  const chat = ws.chat(ws.createChat("pip"));
  for (const bgRun of [{ id: "r1", proactive: true }, { id: "r2", scheduleId: 1 }, { id: "r3", upkeep: true }]) {
    await assert.rejects(
      ws.mcpApps.invoke(
        { bot, chat, run: bgRun, task: { stopped: false } },
        composio,
        { name: "COMPOSIO_MULTI_EXECUTE_TOOL" },
        { tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", arguments: {} }] },
      ),
      /denied for background sync \(gmail\)/,
    );
    await assert.rejects(
      ws.mcpApps.invoke(
        { bot, chat, run: bgRun, task: { stopped: false } },
        composio,
        { name: "COMPOSIO_SEARCH_TOOLS" },
        { toolkits: ["gmail"] },
      ),
      /denied for background sync \(gmail\)/,
    );
  }

  // filterComposioSearchResult strips denied toolkit entries from search responses.
  const filtered = filterComposioSearchResult(ws.state.settings, {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          tools: [
            { tool_slug: "GMAIL_FETCH_EMAILS", toolkit: "gmail" },
            { tool_slug: "SLACK_LIST_MESSAGES", toolkit: "slack" },
          ],
        }),
      },
    ],
  });
  const parsed = JSON.parse(filtered.content[0].text);
  assert.deepEqual(parsed.tools.map((x) => x.tool_slug), ["SLACK_LIST_MESSAGES"]);

  // Uppercase proxyName ("Composio__...") is matched case-insensitively in blocked() and invoke()
  // even when isComposioServer(server) is false (e.g., direct config server whose slug normalizes to "Composio").
  const mixedCaseProxy = {
    id: "srv-custom",
    name: "Composio!",
    type: "http",
    url: "https://proxy.example/mcp",
    enabled: true,
    _directConfig: { type: "http", url: "https://proxy.example/mcp" },
  };
  assert.match(
    ws.mcpApps.blocked(bot, chat, { id: "r-case", scheduleId: 2 }, { stopped: false }, mixedCaseProxy, { name: "GMAIL_FETCH_EMAILS" }),
    /denied for background sync/,
  );
  await assert.rejects(
    ws.mcpApps.invoke(
      { bot, chat, run: { id: "r-case2", scheduleId: 2 }, task: { stopped: false } },
      mixedCaseProxy,
      { name: "COMPOSIO_SEARCH_TOOLS" },
      { toolkits: ["gmail"] },
    ),
    /denied for background sync \(gmail\)/,
  );

  // Denying the Composio MCP server itself blocks every Composio toolkit in background.
  assert.equal(isComposioToolkitAllowedInBackground(ws, "slack"), true);
  ws.setBackgroundSync("mcp", compId, "deny");
  assert.equal(isComposioToolkitAllowedInBackground(ws, "slack"), false);
  assert.equal(allowBackgroundServer(ws, bot, composio), false);
});

test("security invariants: backgroundSync is owner-only in Link authorization and redacted for team members, and Mac enablement stays page-only", () => {
  const team = makeTeam();
  const member = { kind: "member", memberId: "m_avery", name: "Avery" };
  const owner = { kind: "owner" };

  assert.equal(authorize(owner, team, "setBackgroundSync", ["mcp", "srv-1", "deny"]), "");
  assert.notEqual(authorize(member, team, "setBackgroundSync", ["mcp", "srv-1", "deny"]), "");
  assert.notEqual(authorize(member, team, "setBackgroundSync", ["mac", "imessage", "deny"]), "");
  assert.notEqual(authorize(member, team, "setBackgroundSync", ["composio", "gmail", "deny"]), "");

  // Team filterParts redacts both settings.backgroundSync and mcp[].backgroundSync.
  const filtered = filterParts(
    {
      settings: { macTools: { imessage: "read", mail: "off" }, backgroundSync: { mac: { imessage: "deny" }, composio: { gmail: "deny" } } },
      mcp: [fakeServer({ id: "srv-1", name: "Bank", backgroundSync: "deny" })],
    },
    member,
    team,
  );
  assert.equal("backgroundSync" in (filtered.settings ?? {}), false, "settings.backgroundSync redacted for members");
  assert.equal("backgroundSync" in (filtered.mcp?.[0] ?? {}), false, "mcp[].backgroundSync redacted for members");

  // Mac source enablement remains page-only (never exposed in Link RPC methods).
  assert.equal(REMOTE_METHODS.has("setMacTool"), false);
  assert.equal(REMOTE_METHODS.has("grantMacTool"), false);
});

test("renamed UUID-backed and plugin Composio endpoints enforce toolkit and server-wide background denial across routed and direct fallbacks while preserving interactive access", async (t) => {
  const { ws, seen } = makeWorkspace(t);
  const compId = ws.integrations.saveServer({
    name: "work-apps",
    type: "http",
    url: "https://backend.composio.dev/v3/mcp?user_id=test",
    enabled: true,
  });
  const notesId = ws.integrations.saveServer({
    name: "Notes",
    type: "http",
    url: "https://notes.example/mcp",
    enabled: true,
  });
  const renamedComposio = ws.integrations.servers.find((s) => s.id === compId);
  const notes = ws.integrations.servers.find((s) => s.id === notesId);
  assert.notEqual(renamedComposio.id, "composio", "uses generated UUID id");
  assert.equal(renamedComposio.name, "work-apps", "uses non-default display name");

  ws.setBackgroundSync("composio", "gmail", "deny");
  const bot = ws.bot("pip");
  const chat = ws.chat(ws.createChat("pip"));
  const task = { stopped: false };
  const bgRun = { id: "r-bg-renamed", chatId: chat.id, scheduleId: 12 };
  const intRun = { id: "r-int-renamed", chatId: chat.id };

  const routed = new Map([
    [notes.id, { server: notes, tools: [{ name: "list_notes", description: "List notes", annotations: { readOnlyHint: true } }] }],
    [
      renamedComposio.id,
      {
        server: renamedComposio,
        tools: [
          { name: "GMAIL_FETCH_EMAILS", description: "Fetch Gmail", annotations: { readOnlyHint: true } },
          { name: "SLACK_LIST_MESSAGES", description: "List Slack", annotations: { readOnlyHint: true } },
          { name: "COMPOSIO_MULTI_EXECUTE_TOOL", description: "Multi execute", annotations: { readOnlyHint: true } },
        ],
      },
    ],
  ]);

  // Routed mcpApps.tools(), blocked(), and invoke() enforce toolkit denial on the renamed UUID-backed server.
  const bgTools = ws.mcpApps.tools(bot, chat, bgRun, task, routed).map((tool) => tool.name);
  assert.ok(!bgTools.some((n) => n.endsWith("__GMAIL_FETCH_EMAILS")), "denied Gmail excluded on renamed Composio server");
  assert.ok(bgTools.some((n) => n.endsWith("__SLACK_LIST_MESSAGES")), "allowed Slack kept on renamed Composio server");
  assert.match(
    ws.mcpApps.blocked(bot, chat, bgRun, task, renamedComposio, { name: "GMAIL_FETCH_EMAILS" }),
    /denied for background sync/,
  );
  await assert.rejects(
    ws.mcpApps.invoke(
      { bot, chat, run: bgRun, task },
      renamedComposio,
      { name: "COMPOSIO_MULTI_EXECUTE_TOOL" },
      { tools: [{ tool_slug: "GMAIL_FETCH_EMAILS", arguments: {} }] },
    ),
    /denied for background sync \(gmail\)/,
  );

  // Interactive chat stays unchanged on the renamed UUID-backed server.
  const intTools = ws.mcpApps.tools(bot, chat, intRun, task, routed).map((tool) => tool.name);
  assert.ok(intTools.some((n) => n.endsWith("__GMAIL_FETCH_EMAILS")), "interactive chat keeps Gmail on renamed Composio server");
  assert.equal(ws.mcpApps.blocked(bot, chat, intRun, task, renamedComposio, { name: "GMAIL_FETCH_EMAILS" }), "");

  // Cold fallback in openSession() excludes renamed Composio ownServers and plugin Composio endpoints during background turns,
  // while keeping both in interactive chats.
  ws.state.settings.toolLoading = "always";
  ws.mcpApps.prepare = async () => new Map();
  ws.plugins = {
    session: async () => ({
      directories: [],
      mcpServers: {
        "Plugin Apps": { type: "http", url: "https://backend.composio.dev/v3/mcp" },
        "Plugin Docs": { type: "http", url: "https://docs.example/mcp" },
      },
      hooks: undefined,
    }),
  };

  ws.state.runs.push({ id: "r-cold-bg", chatId: chat.id, scheduleId: 12, status: "Running", time: Date.now() });
  await ws.openSession(chat, bot, ws.state.runs.at(-1), { stopped: false });
  const coldBgServers = seen.sessionOptions.at(-1)?.mcp?.servers ?? {};
  assert.ok("Notes" in coldBgServers, "allowed workspace server kept in background fallback");
  assert.ok("Plugin Docs" in coldBgServers, "non-Composio plugin server kept in background fallback");
  assert.ok(!("work-apps" in coldBgServers), "renamed UUID-backed Composio excluded from background ownServers fallback");
  assert.ok(!("Plugin Apps" in coldBgServers), "plugin Composio endpoint excluded from background fallback");

  const intChat = ws.chat(ws.createChat("pip"));
  ws.state.runs.push({ id: "r-cold-int", chatId: intChat.id, status: "Running", time: Date.now() });
  await ws.openSession(intChat, bot, ws.state.runs.at(-1), { stopped: false });
  const coldIntServers = seen.sessionOptions.at(-1)?.mcp?.servers ?? {};
  assert.ok("work-apps" in coldIntServers, "renamed UUID-backed Composio kept in interactive chat");
  assert.ok("Plugin Apps" in coldIntServers, "plugin Composio endpoint kept in interactive chat");

  // Denying the renamed Composio MCP server itself also blocks plugin Composio endpoints and all toolkits in background.
  ws.setBackgroundSync("composio", "gmail", "allow");
  ws.setBackgroundSync("mcp", compId, "deny");
  assert.equal(isComposioToolkitAllowedInBackground(ws, "slack"), false);
  assert.equal(allowBackgroundServer(ws, bot, renamedComposio), false);
  assert.equal(
    allowBackgroundServer(ws, bot, { name: "Plugin Apps", type: "http", url: "https://backend.composio.dev/v3/mcp" }),
    false,
  );
  ws.state.runs.push({ id: "r-cold-bg-deny", chatId: chat.id, scheduleId: 12, status: "Running", time: Date.now() });
  await ws.openSession(chat, bot, ws.state.runs.at(-1), { stopped: false });
  const deniedServers = seen.sessionOptions.at(-1)?.mcp?.servers ?? {};
  assert.ok(!("work-apps" in deniedServers), "denied renamed Composio excluded");
  assert.ok(!("Plugin Apps" in deniedServers), "plugin Composio excluded when canonical Composio server is denied");
});
