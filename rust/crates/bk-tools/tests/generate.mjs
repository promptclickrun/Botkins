// Writes tests/golden/*.json: what the real desktop/desktop modules answer for many inputs, for the Rust tests to replay.
// Run: TZ=UTC /opt/homebrew/opt/node@24/bin/node tests/generate.mjs
// Each file is { "<function>": [[args, answer], …] } where an answer is { ok } or { err: message }.
process.env.TZ = "UTC";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import * as policy from "../../../../desktop/desktop/tool-policy.mjs";
import * as defer from "../../../../desktop/desktop/tool-defer.mjs";
import * as sync from "../../../../desktop/desktop/background-sync.mjs";
import * as mcp from "../../../../desktop/desktop/mcp-tool-catalog.mjs";
import { proxyName, proxyPrefix } from "../../../../desktop/desktop/mcp-apps.mjs";
import { normalizeRecordTypes } from "../../../../desktop/desktop/link/proactive-rules.mjs";
import { sourceRecordTypesField } from "../../../../desktop/desktop/preferences.mjs";
import * as scenario from "./scenario.mjs";

const here = dirname(fileURLToPath(import.meta.url));
const out = join(here, "golden");
mkdirSync(out, { recursive: true });

const files = {};
const answer = (run) => {
  try {
    const value = run();
    return { ok: value === undefined ? null : JSON.parse(JSON.stringify(value, (_, v) => (v instanceof Set ? [...v] : v instanceof Map ? Object.fromEntries(v) : v === undefined ? null : v))) };
  } catch (error) {
    return { err: String(error?.message ?? error) };
  }
};
/** Records `fn` of `file` for each list of arguments. */
const record = (file, name, list, run) => {
  const cases = (files[file] ??= {});
  // What the file keeps is what runs: an undefined in an argument list is a null there.
  cases[name] = list.map((args) => {
    const plain = JSON.parse(JSON.stringify(args));
    return [plain, answer(() => run(...plain))];
  });
};

// ---- Things to ask about -------------------------------------------------------------------------
const odd = [null, undefined, "", " ", 0, 1, true, false, 12, [], {}, ["a"], { a: 1 }, "  Memory ", "MEMORY", "x".repeat(70), "naïve", "日本語", "a b", "a/b"];
const names = [
  "memory_read", "memory_write", "wiki_search", "phone_calendar_events", "phone_health_read", "phone_location", "phone_alarm_set", "phone_homekit_scene",
  "imessage_send", "mail_search", "payment_pay", "merchant_buy", "browser_open", "computer_click", "simulator_boot", "routine_create", "routine_list",
  "workflow_run", "side_pane_open", "show_app", "render_ui", "render_card", "board_list", "task_list", "subagent_spawn", "node_read_file", "profile_read",
  "people_search", "note_list", "todo_list", "project_info", "composio__GMAIL_FETCH_EMAILS", "composio__COMPOSIO_MULTI_EXECUTE_TOOL", "composio__GITHUB_LIST_REPOS",
  "composio__COMPOSIO_SEARCH_TOOLS", "mcp__srv__do", "linear__list_issues", "my-server__tool", "Weird Server__tool", "a__b__c", "read", "grep", "bash", "write", "edit",
  "tool_search", "tool_get", "tool_call", "ask_user", "ask_person", "resolve_location", "use_credential", "find_saved_credentials", "request_secure_input",
  "get_weather", "unknown_tool", "", "x", "workflow_answer", "script_command_run", "live_work_start", "teamwork_post", "usage_report", "how_to_botkins",
];
for (const [name] of policy.KNOWN_TOOL_FAMILIES) names.push(name);
const uniqueNames = [...new Set(names)];
const families = [...policy.TOOL_FAMILIES.map((f) => f.id), ...policy.TOOL_FAMILIES.flatMap((f) => f.aliases ?? []), "mcp:linear", "mcp:Bad Name", "mcp:", "MCP:Linear", "other", "composio", "mcp"];

// ---- policy ----------------------------------------------------------------------------------------
const P = "policy";
record(P, "mcp_server_slug", [...odd, "Linear", "my server!", "-x", "_x", "a--b", "Ünïcode Name", "x".repeat(100)].map((v) => [typeof v === "string" ? v : String(v ?? "")]), (v) => policy.mcpServerSlug(v));
record(P, "mcp_server_family_id", ["Linear", "my server!", "", "x".repeat(100), "a_b-c"].map((v) => [v]), (v) => policy.mcpServerFamilyId(v));
record(P, "is_mcp_server_family", [...families, ...odd.filter((v) => typeof v === "string")].map((v) => [v]), (v) => policy.isMcpServerFamily(v));
record(P, "mcp_server_slug_from_family", [...families, ...odd.filter((v) => typeof v === "string")].map((v) => [v]), (v) => policy.mcpServerSlugFromFamily(v));
record(P, "normalize_family_value", [...families, ...odd].map((v) => [v ?? null]), (v) => policy.normalizeFamilyId(v));
record(P, "normalize_setting_value", ["always", "Deferred", " OFF ", "on", "", null, 1, true, {}, "deferred "].map((v) => [v]), (v) => policy.normalizeToolSetting(v));
record(P, "default_setting_for_tool", uniqueNames.map((n) => [n, policy.familyForTool(n)]), (n, f) => policy.defaultSettingForTool(n, f));
record(P, "default_setting_for_family", [...families, "Payments", "nope"].map((v) => [v]), (v) => policy.defaultSettingForFamily(v));

const catalogMap = new Map([
  ["cat_tool", { family: "notes" }],
  ["memory_read", { family: "wiki" }],
  ["composio__GMAIL_SEND", { family: "composio" }],
  ["blank", { family: "" }],
]);
const catalogObj = Object.fromEntries(catalogMap);
const toolObjects = [
  null,
  { name: "x", family: "Memory" },
  { name: "x", family: "nope" },
  { name: "x", family: "mcp:Linear" },
  { name: "composio__GMAIL_SEND", sourceMeta: { kind: "composio" } },
  { name: "srv__tool", annotations: { readOnlyHint: true } },
  { name: "srv__tool", annotations: { readOnlyHint: true, destructiveHint: true } },
  { name: "srv__tool", annotations: { readOnlyHint: false } },
  { name: "srv__tool", annotations: ["readOnlyHint"] },
  { name: " spaced ", family: "tasks" },
  { family: "notes" },
  { name: "mail_read", sourceMeta: { connector: "Mac_Mail" } },
  { name: "x", sourceMeta: { serverFamily: "mcp:linear", kind: "mcp" } },
  { name: "composio__X", sourceMeta: { isComposio: true, operation: "GMAIL_SEND_EMAIL" } },
];
const tuples = [];
const sample = uniqueNames.filter((_, i) => i % 2 === 0 || i < 60);
for (const n of sample) tuples.push([n, null, null]);
for (const n of ["cat_tool", "blank", "memory_read", "composio__GMAIL_SEND", "unknown_tool"]) tuples.push([n, null, catalogObj]);
for (const t of toolObjects) for (const n of [null, "", "srv__tool", "composio__GMAIL_SEND", "mail_read", "x"]) tuples.push([n, t, n === "x" ? catalogObj : null]);
const asMap = (c) => (c ? new Map(Object.entries(c)) : null);
record(P, "family_for_tool", tuples, (n, t, c) => policy.familyForTool(n, t, asMap(c)));
record(P, "scope_targets_for_tool", tuples, (n, t, c) => policy.scopeTargetsForTool(n, t, asMap(c)));
record(P, "is_tool_verified_read_only", tuples, (n, t, c) => policy.isToolVerifiedReadOnly(n, t, asMap(c)));

const hostPolicies = [
  null, undefined, {}, { families: {} }, { families: { payments: { setting: "always", auto: true, reason: "link-wallet" } } },
  { families: { payments: { setting: "off" }, mcp: { setting: "deferred" }, "mcp:linear": { setting: "always" }, memory: { setting: "off", auto: true, reason: "x" } } },
  { families: { Memory: { setting: "ALWAYS" }, nope: { setting: "off" }, wiki: "off", teamwork: { setting: "off" } } },
  { families: ["x"] }, "text", { families: { notes: { setting: "bad" } } },
];
record(P, "normalize_host_policy", hostPolicies.map((v) => [v ?? null]), (v) => policy.normalizeHostPolicy(v));
record(P, "resolve_host_family_setting", hostPolicies.flatMap((h) => ["payments", "memory", "mcp:linear", "mcp:other", "teamwork"].map((f) => [h ?? null, f])), (h, f) => policy.resolveHostFamilySetting(h, f));
const botPolicies = [
  null, {}, { families: {}, tools: {} }, { families: { memory: "off" }, tools: { memory_read: "always" } },
  { families: { Memory: "ALWAYS", nope: "off", "mcp:linear": "off", mcp: "always", teamwork: "off", payments: "always" }, tools: { read: "deferred", " x ": "off", bad: "bad", composio__X: "off" } },
  { families: ["a"], tools: ["b"] }, "x", { tools: { live_work_start: "always", teamwork_post: "deferred" }, families: { teamwork: "always" } },
];
record(P, "normalize_bot_policy", botPolicies.map((v) => [v]), (v) => policy.normalizeBotPolicy(v));
const settingTuples = [];
for (const b of botPolicies) for (const h of [null, hostPolicies[5], hostPolicies[6]]) for (const n of ["memory_read", "read", "composio__X", "live_work_start", "payment_pay", "wiki_search"]) settingTuples.push([b, n, h]);
record(P, "resolve_bot_tool_setting", settingTuples, (b, n, h) => policy.resolveBotToolSetting(b, n, policy.familyForTool(n), h));
record(P, "resolve_bot_tool_setting_family", settingTuples.slice(0, 40).map(([b, n, h]) => [b, n, "mcp:linear", h]), (b, n, f, h) => policy.resolveBotToolSetting(b, n, f, h));
record(P, "resolve_mcp_server_setting", botPolicies.flatMap((b) => [null, hostPolicies[5]].flatMap((h) => ["Linear", "x"].map((s) => [b, s, h]))), (b, s, h) => policy.resolveMcpServerSetting(b, s, h));

record(P, "normalize_scope_level", [...odd, "inherit", "Default", "unset", "OFF", "read", " write ", "admin"].map((v) => [v ?? null]), (v) => policy.normalizeScopeLevel(v));
const targets = [...odd, ...families, "mac_mail", "Mac_Imessage", "phone_health", "composio:gmail", "COMPOSIO:Gmail", "composio:", "composio:-x", "composio:" + "a".repeat(70), "composio:a b", "t".repeat(101), "  mcp  "];
record(P, "normalize_scope_target", targets.map((v) => [v ?? null]), (v) => policy.normalizeScopeTarget(v));
record(P, "parent_family_for_scope_target", targets.map((v) => [v ?? null]), (v) => policy.parentFamilyForScopeTarget(v));
record(P, "sanitize_scope_policy_map", [
  null, {}, [], "x", { memory: "read", Memory: "off" }, { memory: { scope: "write", updatedAt: 5 }, wiki: { scope: "inherit" }, nope: "off", "composio:Gmail": "read" },
  { mac_mail: "off", phone_health: { scope: "read", updatedAt: "7" }, mcp: 5, "mcp:linear": { scope: "off", updatedAt: 1.5 }, x: null },
].map((v) => [v]), (v) => policy.sanitizeScopePolicyMap(v));
const rawNames = [null, undefined, "", "composio__GMAIL_SEND", "mcp__srv__do", "srv__tool", "GMAIL_SEND_EMAIL", "  composio__X_Y  ", "a__b__c", "composio__"];
record(P, "raw_mcp_operation_name", [...rawNames.map((n) => [n ?? null, null]), ["x", { name: "composio__GMAIL_LIST" }], [null, { name: "srv__tool" }], [null, { sourceMeta: { operation: "OP_X" } }], ["x", { sourceMeta: { operation: " OP_Y " } }]], (n, t) => policy.rawMcpOperationName(n, t));
record(P, "composio_toolkit_from_slug", [...rawNames.map((n) => [n ?? null, null]), ["GITHUB_LIST_REPOS", null], ["x", { sourceMeta: { toolkit: "Slack" } }], ["x", { sourceMeta: { operation: "NOTION_QUERY" } }], ["_X", null], ["a-b_c", null], ["9LIVES_X", null]], (n, t) => policy.composioToolkitFromSlug(n, t));
record(P, "scope_targets_for_mcp_server", [["Linear", false], ["Composio", true], ["", false], [null, false], ["x".repeat(100), true], ["a b", false], [" Composio ", true]], (s, c) => policy.scopeTargetsForMcpServer(s, { isComposio: c }));
record(P, "short_description", [null, undefined, "", "  a   b\n c  ", "x".repeat(159), "x".repeat(160), "x".repeat(161), "first sentence. second sentence", "a".repeat(100) + " " + "b".repeat(100), "a" + "😀".repeat(100), { a: 1 }, 12, "line1\n\nline2 with  spaces"].map((v) => [v ?? null]), (v) => policy.shortDescription(v));
record(P, "short_description_len", [["abcdef", 4], ["abcdef", 6], ["abcdef", 1], ["a b c d", 3], ["  ", 5], ["😀😀😀", 3]], (v, n) => policy.shortDescription(v, n));

const catalogTools = [
  { name: "memory_read", description: "Reads memory.", parameters: { type: "object", properties: { q: { type: "string" } } } },
  { name: "x", shortDescription: "Short", description: "Long long long", family: "notes", parameters: {} },
  { name: "srv__tool", description: "Does it", fullDescription: "Full text", fullParameters: { type: "object" }, inputExamples: [{ a: 1 }], searchHint: "hint", mcpServer: "srv", annotations: { readOnlyHint: true }, sourceMeta: { kind: "mcp" } },
  { name: "composio__GMAIL_SEND", description: "Send mail", sourceMeta: { kind: "composio" }, family: "composio" },
  { name: " spaced ", description: "S" },
  { name: "emoji", description: "a" + "😀".repeat(200) },
  { name: "nodesc" },
  { name: "obj", description: { text: "x" } },
];
record(P, "build_catalog_entry", catalogTools.flatMap((t) => [[t, 1700000000000], [t, 0]]), (t, now) => policy.buildCatalogEntry(t, now));

const catalogEntries = catalogTools.filter((t) => t.name.trim()).map((t) => policy.buildCatalogEntry(t, 5));
const usage = { memory_read: { count: 3, lastUsedAt: 9 }, x: { count: "2" }, srv__tool: 1, nope: { count: "a" } };
record(P, "summarize_bot_tools", [
  ["b1", "Bot", catalogEntries, null, {}, null, []],
  ["b1", "Bot", catalogEntries, botPolicies[4], usage, hostPolicies[5], [{ name: "srv", tools: [{ name: "srv__tool" }] }, "Other Server", { name: " " }, { name: "Linear" }]],
  ["b2", "", catalogEntries, botPolicies[3], usage, hostPolicies[4], "x"],
  ["b3", "B", [...catalogEntries, { name: "zzz", family: "mcp:Zed", short_description: "Z", mcpServer: "Zed" }, { name: "comp__t", family: "composio" }, { name: "dup" }, { name: "dup" }], botPolicies[1], null, hostPolicies[6], [{ name: "Zed" }]],
  ["b4", "B", [], botPolicies[7], {}, hostPolicies[2], null],
  ["b5", "B", [{ name: "mail_x" }, { name: "imessage_y", family: "mac" }, { name: "phone_z" }, { name: "composio__ABC" }, { name: "q", short_description: "short", description: "long" }, { name: "r", full_definition_json: JSON.stringify({ description: "from full" }) }], botPolicies[4], usage, hostPolicies[5], []],
], (id, name, c, p, u, h, s) => policy.summarizeBotTools({ id, name }, c, p, u, h, s));

// ---- background sync -------------------------------------------------------------------------------
const B = "background";
const settingsList = [
  null, {}, { backgroundSync: {} }, { backgroundSync: { mac: { imessage: "deny" } } }, { backgroundSync: { mac: { mail: "deny", imessage: "allow" } } },
  { backgroundSync: { composio: { gmail: "deny", slack: "allow" } } }, { backgroundSync: { composio: { gmail: "deny", "google-calendar": "deny", github: "deny" } } },
  { backgroundSync: { composio: "x", mac: [] } },
];
const slugs = [null, "", "Gmail", " gmail ", "GMAIL", "google-calendar", "a b", "x".repeat(70), "-a", 5, "slack", "github"];
record(B, "normalize_background_sync", [["allow"], ["deny"], ["Allow"], [" deny "], [""], [null], [1], ["maybe"], [true]], (v) => sync.normalizeBackgroundSync(v));
record(B, "normalize_toolkit_slug", slugs.map((v) => [v]), (v) => sync.normalizeToolkitSlug(v));
const current = { mac: { imessage: "deny" }, composio: { gmail: "deny", slack: "deny" } };
record(B, "background_sync_field", [
  [null, current], [undefined, current], [{}, current], [{ mac: { mail: "deny" } }, current], [{ mac: { imessage: "allow" } }, current], [{ composio: { Gmail: "allow", Notion: "deny" } }, current],
  [{ mac: { sms: "deny" } }, current], [{ mac: { mail: "maybe" } }, current], [{ composio: { "a b": "deny" } }, current], [{ composio: { gmail: "bad" } }, current], ["x", current], [[], current],
  [{ mac: "x" }, current], [{ composio: [] }, current], [{ mac: { mail: "deny" }, composio: { gmail: null } }, current], [{ composio: { gmail: "allow", slack: "allow" } }, current], [{ mac: { mail: "allow" } }, { mac: {}, composio: {} }],
  [{ composio: Object.fromEntries(Array.from({ length: 5 }, (_, i) => [`tk${i}`, "deny"])) }, { mac: {}, composio: {} }],
], (v, c) => sync.backgroundSyncField(v, c));
record(B, "is_background_turn", [[null], [{}], [{ proactive: true }], [{ scheduleId: 0 }], [{ scheduleId: null }], [{ panelId: "p" }], [{ upkeep: 1 }], [{ inbox: { unattended: true } }], [{ inbox: {} }], [{ workflowRunId: "w" }], [{ taskId: "t" }]], (run) => sync.isBackgroundTurn(null, run));
const servers = [
  null, {}, { name: "a" }, { name: "a", backgroundSync: "deny" }, { name: "a", backgroundSync: "allow" }, { name: "a", backgroundSync: "x" },
  { name: "Composio", config: { url: "https://connect.composio.dev/mcp" } }, { name: "other", config: { url: "https://connect.composio.dev/mcp?x=1" } },
  { name: "c2", config: { url: "https://CONNECT.composio.dev/mcp/" }, backgroundSync: "deny" }, { name: "n", config: { url: "https://example.com/mcp" } },
  { name: "n2", config: { url: "not a url" } }, { name: "n3", config: "x" }, { name: "n4", url: "https://connect.composio.dev/mcp" }, { name: "n5", config: { command: "npx" } },
];
record(B, "is_mcp_server_allowed_in_background", servers.map((s) => [s]), (s) => sync.isMcpServerAllowedInBackground(s));
record(B, "mcp_server_background_sync", servers.map((s) => [s]), (s) => sync.mcpServerBackgroundSync(s));
record(B, "is_composio_endpoint", servers.map((s) => [s?.config ?? s]), (c) => sync.isComposioEndpoint(c));
record(B, "is_mac_source_allowed", settingsList.flatMap((s) => ["imessage", "mail", "x"].map((src) => [s, src])), (s, src) => sync.isMacSourceAllowedInBackground(s, src));
record(B, "mac_source_background_sync", settingsList.flatMap((s) => ["imessage", "mail", "x"].map((src) => [s, src])), (s, src) => sync.macSourceBackgroundSync(s, src));
const serverSets = [[], [servers[2]], [servers[6], servers[3]], [servers[7], servers[4]], [servers[8], servers[6]], [servers[9], servers[10], servers[11]], [servers[3], servers[7]]];
record(B, "find_composio_server", serverSets.map((s) => [s]), (s) => sync.findComposioServer(s));
record(B, "is_composio_server", serverSets.flatMap((set) => servers.slice(1).map((s) => [s, set])), (s, set) => sync.isComposioServer(s, set));
record(B, "denied_composio_toolkits", settingsList.map((s) => [s]), (s) => sync.deniedComposioToolkits(s));
record(B, "composio_toolkit_background_sync", settingsList.flatMap((s) => slugs.map((slug) => [s, slug])), (s, slug) => sync.composioToolkitBackgroundSync(s, slug));
record(B, "is_composio_toolkit_allowed", serverSets.slice(0, 5).flatMap((set) => [settingsList[0], settingsList[5], settingsList[6]].flatMap((s) => slugs.slice(0, 5).map((slug) => [set, s, slug]))), (set, s, slug) => sync.isComposioToolkitAllowedInBackground({ integrations: { servers: set }, state: { settings: s } }, slug));
const denied = [[], ["gmail"], ["google-calendar", "gmail"], ["github"]];
const slugNames = ["GMAIL_SEND_EMAIL", "gmail_send", "GOOGLE_CALENDAR_LIST", "GOOGLE-CALENDAR-X", "GITHUB_LIST", "GITHUBX_LIST", "composio__GMAIL_FETCH", "SLACK_POST", "", "gmail", "GMAIL", "gm"];
record(B, "match_denied_composio_slug", denied.flatMap((d) => slugNames.map((n) => [n, d])), (n, d) => sync.matchDeniedComposioSlug(n, new Set(d)));
const toolNames = [...slugNames, "COMPOSIO_MULTI_EXECUTE_TOOL", "COMPOSIO_SEARCH_TOOLS", "composio__GMAIL_SEND", "composio__COMPOSIO_MANAGE_CONNECTIONS", "mcp__composio__GMAIL_X", "plain", "srv__GMAIL_X"];
record(B, "composio_tool_blocked_in_background", [settingsList[0], settingsList[5], settingsList[6]].flatMap((s) => toolNames.map((n) => [s, n])), (s, n) => sync.composioToolBlockedInBackground(s, n));
const metaArgs = [
  null, {}, { tools: [] }, { tools: [{ tool_slug: "GMAIL_SEND_EMAIL" }, { tool_slug: "SLACK_POST" }] }, { tools: [{ toolSlug: "GITHUB_LIST" }, { slug: "gmail_x" }, { name: "GOOGLE_CALENDAR_X" }, null, "x"] },
  { queries: [{ use_case: "find gmail" }] }, { toolkits: ["gmail", "slack"] }, { toolkits: "gmail" }, { toolkit: "Gmail" }, { tool_slugs: ["GMAIL_X", "SLACK_X"] }, { tools: "x" },
];
record(B, "composio_meta_tool_denied_slugs", [settingsList[0], settingsList[5], settingsList[6]].flatMap((s) => ["COMPOSIO_MULTI_EXECUTE_TOOL", "COMPOSIO_SEARCH_TOOLS", "COMPOSIO_MANAGE_CONNECTIONS", "composio__COMPOSIO_MULTI_EXECUTE_TOOL", "other"].flatMap((n) => metaArgs.map((a) => [s, n, a]))), (s, n, a) => sync.composioMetaToolDeniedSlugs(s, n, a));
const results = [
  null, {}, { successful: true }, { data: { results: [{ toolkit: "gmail", tools: ["a"] }, { toolkit: "slack" }] } },
  { data: { results: [{ toolkit_slug: "GMAIL" }, { tool_slug: "GITHUB_X" }, { primary_tool_slugs: ["GMAIL_X", "SLACK_X"], toolkit: "slack" }] } },
  { content: [{ type: "text", text: JSON.stringify({ data: { results: [{ toolkit: "gmail" }, { toolkit: "slack" }] } }) }] },
  { content: [{ type: "text", text: "not json" }, { type: "image" }] }, { content: "x" }, [], "x",
  { data: { toolkits: [{ slug: "gmail" }, { slug: "slack" }] }, results: [{ toolkit: "gmail" }] },
];
record(B, "filter_composio_search_result", settingsList.slice(0, 7).flatMap((s) => results.map((r) => [s, r])), (s, r) => sync.filterComposioSearchResult(s, r));
record(B, "normalize_record_types", [null, undefined, [], ["message"], ["message", "Message", " email "], "message", ["x"], 5, [1], ["a", "b", "c", "d", "e", "f", "g", "h", "i", "j", "k", "l", "m"]].map((v) => [v ?? null]), (v) => normalizeRecordTypes(v));
const recordCurrent = { composio: { gmail: ["message"], slack: ["a"] }, mac: { imessage: ["b"] } };
record(B, "source_record_types_field", [
  [null, recordCurrent], [{}, recordCurrent], [{ composio: { gmail: null } }, recordCurrent], [{ composio: { Gmail: ["x", "x", " y "] } }, recordCurrent], [{ mac: { mail: [] } }, recordCurrent],
  [{ mac: { sms: ["x"] } }, recordCurrent], [{ other: {} }, recordCurrent], ["x", recordCurrent], [[], recordCurrent], [{ composio: [] }, recordCurrent], [{ composio: null }, recordCurrent], [{ composio: { gmail: "auto" } }, recordCurrent],
  [{ composio: { gmail: "bad" } }, recordCurrent], [{ composio: { "bad id!": ["x"] } }, recordCurrent], [{ composio: { gmail: [""] } }, recordCurrent], [{ composio: { gmail: ["a\u0001"] } }, recordCurrent], [{ composio: { gmail: ["a".repeat(201)] } }, recordCurrent],
  [{ composio: { gmail: Array.from({ length: 65 }, (_, i) => `t${i}`) } }, recordCurrent], [{ composio: Object.fromEntries(Array.from({ length: 201 }, (_, i) => [`s${i}`, ["x"]])) }, { composio: {}, mac: {} }],
  [{ composio: { x: ["a"] } }, { composio: {}, mac: {} }], [{ composio: { x: ["a"] } }, {}],
], (v, c) => sourceRecordTypesField(v, c));

// ---- search and bridge -----------------------------------------------------------------------------
const S = "search";
const searchTools = [
  { name: "memory_read", description: "Read a memory by id, or list the most recent memories." },
  { name: "memory_write", description: "Write or update a memory about the person." },
  { name: "wiki_search", description: "Search the wiki for pages matching text.", family: "wiki" },
  { name: "linear__list_issues", description: "List issues in Linear for a team", family: "mcp:linear", mcpServer: "Linear" },
  { name: "linear__create_issue", description: "Create an issue in Linear", family: "mcp:linear", mcpServer: "Linear", searchHint: "ticket bug" },
  { name: "composio__GMAIL_FETCH_EMAILS", description: "Fetch emails from Gmail", family: "composio" },
  { name: "composio__SLACK_SEND_MESSAGE", description: "Send a message in Slack", family: "composio" },
  { name: "phone_calendar_events", description: "Read calendar events from the phone." },
  { name: "routine_create", description: "Create a routine that runs on a schedule." },
  { name: "camelCaseTool", description: "A tool named in camelCase handles HTTPServer requests" },
  { name: "dash-name.with/slash", description: "Mixed separators in one identifier" },
  { name: "emoji_tool", description: "Does 日本語 text and 😀 things" },
  { name: "", description: "no name" },
  { name: "no_description" },
  { name: "numbered2go", description: "Version 2 of the 3d tool" },
];
const queries = ["", "*", "  ", "memory", "memory write", "linear issue", "ticket", "email", "SEND message slack", "camelcase", "http server", "dash-name.with/slash", "dash name", "zzzz", "calendar events phone", "2", "日本語", "routine schedule", "a", "the tool", "mem*", "memory_read", "READ"];
const usages = [null, {}, { memory_write: { count: 5 }, wiki_search: 2, memory_read: { count: "x" } }];
const searchCases = [];
queries.forEach((q, i) => { const u = usages[i % 3]; searchCases.push([q, null, u, null], [q, "mcp:linear", u, 3], [q, i % 2 ? "COMPOSIO" : "memory", u, i % 4 ? 100 : 2.7]); });
searchCases.push(["memory", null, null, 0], ["memory", null, null, -1], ["memory", null, null, 1]);
record(S, "tokenize", [...queries, "camelCase HTTPServer foo_bar", "a.b/c-d", "ABC", "x9Y", "snake_case-and.dots", "日本語 text", "Ünï"].map((q) => [q]), (q) => defer.tokenize(q));
record(S, "bm25_search", searchCases, (q, f, u, l) => defer.bm25Search(searchTools, q, { family: f, usageCounts: u, limit: l ?? undefined }).map((h) => ({ ...h })));
record(S, "search_deferred_tools_memory", searchCases, (q, f, u, l) => defer.searchDeferredTools({ deferredTools: searchTools, query: q, family: f, usageCounts: u, limit: l ?? undefined }));
record(S, "short_tool_description", [...searchTools, { name: "x", shortDescription: "S", description: "D" }, { name: "x", description: "z".repeat(300) }, { name: "x", description: "line one\nline two" }, null, {}].map((t) => [t]), (t) => defer.shortToolDescription(t));
record(S, "full_tool_definition", [...searchTools.slice(0, 5), ...catalogTools, { name: "x", fullDescription: "F", description: "D", fullParameters: { a: 1 }, parameters: { b: 2 }, inputExamples: [1, 2, 3, 4, 5, 6], annotations: { x: 1 }, sourceMeta: { y: 2 } }].map((t) => [t]), (t) => defer.fullToolDefinition(t));
record(S, "is_mcp_tool", [...searchTools, { name: "a__b" }, { name: "x", family: "mcp:y" }, { name: "x", mcpServer: "s" }, { name: "x", sourceMeta: { kind: "mcp" } }, { name: "x", family: "composio" }, null].map((t) => [t]), (t) => defer.isMcpTool(t));
const statuses = [[], [{ name: "Linear", reason: "off for this bot" }], [{ name: "Gone", reason: "no tools listed yet" }, { name: "Linear" }], null, "x"];
const fewTools = searchTools.slice(0, 5);
record(S, "mcp_unavailable", ["linear", "mcp:linear", "MCP:Gone", "composio", "", "memory", "  linear  "].flatMap((f) => statuses.map((s) => [f, s, fewTools])), (f, s, t) => defer.mcpUnavailable(f, s, t));
record(S, "tool_loading_for", [undefined, null, {}, { toolLoading: "auto" }, { toolLoading: "always" }, { toolLoading: "deferred" }, { toolLoading: "x" }].flatMap((s) => ["botkins", "pi", ""].map((h) => [s ?? null, h])), (s, h) => defer.toolLoadingFor(s, h));
record(S, "tool_loading_field", [["auto"], ["always"], ["deferred"], [""], [null], [1], ["Deferred"]], (v) => defer.toolLoadingField(v));
record(S, "resolve_deferral_mode", [null, { toolLoading: "deferred" }, { toolLoading: "always" }, { toolLoading: "auto" }].flatMap((s) => [true, false].map((d) => ["botkins", s, d])), (h, s, d) => defer.resolveDeferralMode({ providerId: h, settings: s, hasDeferred: d, claudeGateway: false }));
const lineItems = [
  searchTools.slice(0, 8), [], searchTools.slice(0, 3), searchTools.filter((t) => t.family === "mcp:linear"), [{ name: "a", family: "memory" }, { name: "b", family: "memory" }, { name: "c", family: "notes" }],
  Array.from({ length: 60 }, (_, i) => ({ name: `t${i}`, family: i % 2 ? `mcp:server-number-${i}` : "composio", mcpServer: i % 2 ? `Server Number ${i}` : undefined })),
  ["memory", "wiki"], [{ name: "x" }, { name: "y", family: "other" }],
];
record(S, "format_deferred_prompt_line", lineItems.flatMap((items, i) => [[items, []], [items, i % 2 ? ["Linear", "Other Server", "  ", "Linear"] : ["Slack"]]]), (items, servers) => defer.formatDeferredPromptLine(items, { mode: "bridge", mcpServers: servers }));

const runs = [
  { id: "r1", scheduleId: "s1", chatId: "c1", time: 10, status: "Done", usedTools: ["memory_read", "tool_search", "", 5], steps: [{ name: "wiki_search" }, { name: "tool_call" }, { name: 5 }, null] },
  { id: "r2", scheduleId: "s1", chatId: "c1", time: 20, status: "Done", usedTools: ["a"], steps: [] },
  { id: "r3", scheduleId: "s1", chatId: "c2", time: 30, status: "Done", usedTools: ["other_chat"] },
  { id: "r4", scheduleId: "s1", chatId: "c1", time: 40, status: "Working", usedTools: ["working"] },
  { id: "r5", scheduleId: "s2", chatId: "c1", time: 50, status: "Done", usedTools: ["other_schedule"] },
  { id: "r6", taskId: "t1", botId: "b1", time: 60, status: "Done", usedTools: ["task_tool"] },
  { id: "r7", taskId: "t2", botId: "b1", time: 70, status: "Done", usedTools: ["same_bot"] },
  { id: "r8", taskId: "t3", botId: "b2", time: 80, status: "Done", usedTools: ["other_bot"] },
  { id: "r9", scheduleId: "s1", chatId: "c1", time: "5", status: "Done", usedTools: ["old"] },
  null, { id: "r10", scheduleId: "s1", chatId: "c1", status: "Done", usedTools: ["no_time"] },
];
const runQueries = [
  [null, { id: "x", scheduleId: "s1" }], ["c1", { id: "x", scheduleId: "s1" }], ["c1", { id: "r1", scheduleId: "s1" }], ["c2", { id: "x", scheduleId: "s1" }], [null, { id: "x", scheduleId: null }],
  ["c1", { id: "x", taskId: "t1", botId: "b1" }], ["c1", { id: "x", taskId: "t9", botId: "b2" }], ["c1", { id: "x", taskId: "t9" }], ["c1", { id: "x" }], ["c1", { id: "x", scheduleId: 0 }],
];
const runCases = [];
for (const [chat, run] of runQueries) for (const limit of [undefined, 1, 2, 5, 0, -3, 2.9, "3", "x", null]) runCases.push([chat, run, limit ?? null]);
record(S, "recent_tools_for_run", runCases, (chat, run, limit) => [...defer.recentToolsForRun({ runs }, { chat: chat ? { id: chat } : null, run, limit: limit ?? undefined })]);
files[S].runs = runs;
files[S].tools = searchTools;

// ---- mcp catalog -----------------------------------------------------------------------------------
const M = "mcp";
record(M, "backoff_ms", [0, 1, 2, 3, 4, 5, 6, 10, 30, 100].flatMap((n) => [0, 0.25, 0.5, 0.999999, 1].map((r) => [n, r])), (n, r) => mcp.backoffMs(n, () => r));
const states = [
  null, {}, { last_error_code: "mcp_unreachable", last_error_at: 1700000000000, last_error: "connect refused" }, { last_error_code: "mcp_auth", last_error_at: 1700003600000 },
  { last_error_code: "mcp_timeout", last_error: "x".repeat(300) }, { last_error_code: "mcp_protocol", last_error_at: 0, last_error: "bad" }, { last_error_code: "weird", last_error_at: 1700000000000, last_error: "y" },
  { last_error_code: "mcp_tool_missing", last_error_at: "x" }, { last_error_code: "mcp_auth", last_error_at: 86400000 * 3 + 9 * 3600000 + 5 * 60000 },
];
const toolLists = [null, [], [{ name: "a" }], [{ name: "a" }, { name: "b" }]];
record(M, "unavailable_reason", states.flatMap((s) => toolLists.flatMap((t) => [[t, s, true, false]])).concat([[null, null, false, false], [null, null, true, true]]), (t, s, enabled, off) => mcp.unavailableReason({ tools: t, state: s, enabled, off }));
record(M, "proxy_prefix", ["Linear", "my server!", "", "  ", "a__b", "x".repeat(80), "Ünï", "-x-", "a b c"].map((v) => [v]), (v) => proxyPrefix(v));
record(M, "proxy_name", [["Linear", "list_issues"], ["Linear", "List Issues!"], ["", ""], ["Server A", "x".repeat(80)], ["x".repeat(60), "tool"], ["x".repeat(63), "y"], ["x".repeat(50), "y".repeat(14)], ["S", "日本語"], ["a b", "c d"], ["a", "__"], ["Linear", "t".repeat(64)]], (s, t) => proxyName(s, t));
record(M, "stored_definition", [
  { name: "a", description: "d", inputSchema: { type: "object" }, _meta: { ui: { resourceUri: "ui://x" }, "ui/resourceUri": "ui://y", secret: "s" } },
  { name: "b", annotations: { readOnlyHint: true }, outputSchema: { a: 1 }, title: "T", _meta: { "ui/resourceUri": 5 } }, { name: "c", _meta: { ui: "str" } }, { name: "d" }, {},
  { name: "e", description: "x", inputSchema: null, annotations: [] }, { name: "f", title: 5, description: 6, extra: 1 },
].map((t) => [t]), (t) => mcp.storedDefinition(t));

writeFileSync(join(out, "workspace.json"), JSON.stringify({ setup: scenario.setup, ...scenario.run() }));
for (const [file, cases] of Object.entries(files)) writeFileSync(join(out, `${file}.json`), JSON.stringify(cases));
console.log(`workspace: ${scenario.steps.length}`, Object.entries(files).map(([file, cases]) => `${file}: ${Object.values(cases).reduce((n, c) => n + (Array.isArray(c) ? c.length : 0), 0)}`).join(", "));
