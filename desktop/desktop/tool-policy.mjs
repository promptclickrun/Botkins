// Per-bot tool policy, family definitions, defaults, catalog helpers, and single-source enforcement.
//
// Each tool has one of three settings per bot:
//   - "always":   sent in the turn's tool list (and always available in PR 2)
//   - "deferred": shown as "On demand" in the UI; in PR 1 treated the same as "always" in
//                 sessionTools so runtime behavior does not change until PR 2 lands
//   - "off":      omitted from sessionTools and blocked by policyFor
//
// Settings apply per family, with per-tool overrides taking precedence over the family setting.
// Settings are stored in workspace state / SQLite (`bot_tool_policy`), NEVER in AGENTS.md (which
// a bot can rewrite via `profile_write`).
//
// `policyFor(context, bot, chat, run, task, toolName)` is the single decision point shared by
// `workspace.sessionTools` and PR 2's `tool_call`. It returns `"always"`, `"deferred"`, `"off"`,
// or `"denied"` (when the turn kind, member role, or channel profile forbids the tool regardless
// of the bot's setting).

import { createHash } from "node:crypto";
import { RESTRICTED_READ_ONLY_TOOLS } from "./channels/security.mjs";
import { canReadPersonalContext, isPrivateChatOf, turnPerson } from "./continuity-guard.mjs";
import { turnAccess, teamToolAllowed } from "./team-turn.mjs";
import { agentOriginOf } from "./child-work.mjs";
import { isRoutineChat } from "./link/routine-chat.mjs";
import { DEVICE_TOOLS } from "./link/device.mjs";
import {
  COMPOSIO_META_TOOLS,
  composioToolBlockedInBackground,
  findComposioServer,
  isBackgroundTurn,
  isMacSourceAllowedInBackground,
  isMcpServerAllowedInBackground,
  normalizeToolkitSlug,
} from "./background-sync.mjs";

export const TOOL_POLICY_CAPABILITY = "tool-policy-v1";
export const PERMISSIONS_CAPABILITY = "permissions-v1";
export const TOOL_POLICY_SETTINGS = ["always", "deferred", "off"];
export const SCOPE_LEVELS = ["inherit", "off", "read", "write"];
export const STORED_SCOPE_LEVELS = ["off", "read", "write"];
const SETTING_SET = new Set(TOOL_POLICY_SETTINGS);
const STORED_SCOPE_SET = new Set(STORED_SCOPE_LEVELS);
const SCOPE_RANK = { off: 0, read: 1, write: 2, inherit: 3 };

/** Granular built-in connector targets that routines and Spaces can scope independently of their parent family. */
export const CONNECTOR_SCOPE_TARGETS = [
  { id: "mac_imessage", family: "mac", label: "iMessage (Mac)" },
  { id: "mac_mail", family: "mac", label: "Mail (Mac)" },
  { id: "phone_alarms", family: "phone", label: "Alarms (Phone)" },
  { id: "phone_calendar", family: "phone", label: "Calendar (Phone)" },
  { id: "phone_homekit", family: "phone", label: "Apple Home (iPhone)" },
  { id: "phone_reminders", family: "phone", label: "Reminders (iPhone)" },
  { id: "phone_contacts", family: "phone", label: "Contacts (Phone)" },
  { id: "phone_health", family: "phone", label: "Health (Phone)" },
  { id: "phone_location", family: "phone", label: "Location (Phone)" },
  { id: "phone_photos", family: "phone", label: "Photos (Phone)" },
  { id: "phone_music", family: "phone", label: "Apple Music (Phone)" },
  { id: "phone_mail", family: "phone", label: "Mail (Phone)" },
];
const CONNECTOR_TARGET_MAP = new Map(CONNECTOR_SCOPE_TARGETS.map((entry) => [entry.id, entry]));
const COMPOSIO_CONNECTOR_RE = /^composio:([a-z0-9][a-z0-9_-]{0,63})$/i;
const PHONE_READ_ONLY_TOOLS = new Set(DEVICE_TOOLS.filter((tool) => tool.level === "read").map((tool) => tool.name));
const PHONE_SOURCE_BY_TOOL = new Map(DEVICE_TOOLS.map((tool) => [tool.name, tool.source]));

/**
 * Built-in Botkins tools explicitly verified as read-only (no external side effects, no state mutation).
 * Any tool not explicitly verified here or via `tool.readOnly === true` / `tool.sourceMeta?.readOnly === true`
 * / `DEVICE_TOOLS` `level === "read"` / MCP `annotations.readOnlyHint === true` defaults to write (fail-closed).
 */
export const VERIFIED_READ_ONLY_TOOLS = new Set([
  // Memory & profile reads
  "memory_read",
  "memory_search",
  "memory_explain",
  "profile_read",
  "proactive_trace",
  // Wiki, notes, sessions, help, usage
  "wiki_search",
  "wiki_read",
  "note_list",
  "session_search",
  "session_read",
  "how_to_botkins",
  "usage_report",
  // Projects, tasks, panels, board, routines, workflows, scripts (read-only queries)
  "project_info",
  "todo_list",
  "shared_todos",
  "task_list",
  "today_list",
  "space_list",
  "side_pane_list",
  "board_list",
  "board_search_headlines",
  "feed_brief_get",
  "routine_list",
  "routine_notify_targets",
  "workflow_list",
  "workflow_get",
  "script_command_list",
  "search_plugins",
  "check_app_update",
  // Teamwork & node read-only discovery/file reads
  "active_work",
  "list_host_teammates",
  "list_node_hosts",
  "list_node_files",
  "node_read_file",
  "node_stat_file",
  "node_search_files",
  "node_which",
  "node_computer_apps",
  "node_computer_observe",
  "node_screen_info",
  "node_screen_capture",
  // Subagent read-only status/wait
  "subagent_status",
  "subagent_wait",
  // Mac read-only tools
  "imessage_chats",
  "imessage_history",
  "imessage_search",
  "imessage_capabilities",
  "mail_mailboxes",
  "mail_search",
  "mail_read",
  // Phone read-only tools
  ...PHONE_READ_ONLY_TOOLS,
  // Browser read-only inspection
  "browser_list",
  "browser_tabs",
  "browser_snapshot",
  "browser_screenshot",
  "browser_read",
  "browser_text",
  // Computer use & simulator read-only inspection
  "computer_apps",
  "computer_observe",
  "simulator_list",
  "simulator_screenshot",
  // Tool deferral discovery (always read-only)
  "tool_search",
  "tool_get",
  // Credential / OTP metadata lookup (never mutates external systems)
  "find_saved_credentials",
  "find_verification_code",
  "payment_status",
  // Skill reading
  "skill_read",
]);

/**
 * Canonical tool families in display order.
 * `aliases` allows CLI and callers to reference families using familiar short names (e.g. `today`, `vault`).
 */
export const TOOL_FAMILIES = [
  { id: "memory", label: "Memory", description: "Remember, read, and forget durable facts." },
  { id: "profile", label: "Profile", description: "Read and edit the bot's profile files." },
  { id: "people", label: "People & groups", description: "Read, search, and update the owner's relationships graph." },
  { id: "wiki", label: "Wiki", description: "Search, read, and update shared wiki pages." },
  { id: "notes", label: "Working notes", description: "Leave and resolve notes on tasks and projects." },
  { id: "sessions", label: "Past chats", description: "Search and read earlier conversations.", aliases: ["sessionSearch", "session_search", "pastChats"] },
  { id: "help", label: "Botkins help", description: "Look up how Botkins works in the live FAQ.", aliases: ["howTo", "how_to_botkins", "faq"] },
  { id: "usage", label: "Usage & cost", description: "Read what turns cost at API price, by chat, bot or workspace.", aliases: ["usage_report", "cost"] },
  { id: "reactions", label: "Reactions", description: "React to a message with an emoji." },
  { id: "projects", label: "Projects & to-dos", description: "Inspect projects and manage project to-do lists.", aliases: ["todos"] },
  { id: "tasks", label: "Tasks", description: "Create, list, and update Task Board jobs." },
  { id: "teamwork", label: "Teamwork & nodes", description: "Ask teammates for help and work across paired hosts.", aliases: ["nodes"] },
  { id: "subagents", label: "Subagents", description: "Run isolated background subagents." },
  { id: "a2ui", label: "Interactive UI", description: "Render interactive inline A2UI surfaces and forms." },
  { id: "panels", label: "Today & panels", description: "Publish Today/space panels and inline cards.", aliases: ["today"] },
  { id: "sidepane", label: "Side pane", description: "Show and update tabs in the chat side pane.", aliases: ["side_pane"] },
  { id: "board", label: "Board", description: "Post and update Feed, Ideas, and Goals on Today." },
  { id: "apps", label: "Mini apps", description: "Launch and update standalone interactive app windows." },
  { id: "claudeArtifacts", label: "Claude artifacts", description: "Publish and update shareable Claude artifacts.", aliases: ["claude_artifacts"] },
  { id: "images", label: "Image generation", description: "Make and change pictures with the image provider chosen in settings.", aliases: ["image_generation", "generate_image"] },
  { id: "routines", label: "Routines", description: "Create, update, pause, and delete scheduled routines." },
  { id: "workflows", label: "Workflows", description: "Build and run event-based workflow graphs." },
  { id: "phone", label: "Phone", description: "Alarms, calendar, contacts, health, location, photos, music, and mail on a paired phone." },
  { id: "mac", label: "Mac", description: "iMessage and Mail on a Mac host." },
  { id: "browser", label: "Browser", description: "Control paired Chromium extensions or the built-in browser." },
  { id: "merchant", label: "Shopping", description: "Find products and prepare a guest cart at supported stores. Purchases require separate approval." },
  { id: "computerUse", label: "Computer use", description: "Inspect and interact with native desktop apps.", aliases: ["computer_use"] },
  { id: "simulators", label: "Device simulators", description: "List, open, view, and interact with iOS Simulators and Android Emulators.", aliases: ["simulator", "devices"] },
  { id: "composio", label: "Connected apps", description: "Connect and call Composio app tools.", aliases: ["connects"] },
  { id: "secureInputs", label: "Vault & passwords", description: "Saved credentials and secure input prompts.", aliases: ["vault", "secure_inputs"] },
  { id: "payments", label: "Agent payments", description: "One-order Wallet purchases and Stripe Link checkout.", aliases: ["link_payments", "linkWallet"] },
  { id: "plugins", label: "Plugins", description: "Search and propose Botkins plugins." },
  { id: "mcp", label: "MCP servers", description: "Default policy for tools from connected MCP servers." },
  { id: "hooks", label: "Hooks", description: "List and propose lifecycle hooks that run a command at chat events.", aliases: ["lifecycle_hooks"] },
  { id: "scriptCommands", label: "Script commands", description: "List and propose approved shell script commands.", aliases: ["script_commands"] },
  { id: "updates", label: "App updates", description: "Check for and install Botkins app updates." },
];

const FAMILY_BY_ID = new Map(TOOL_FAMILIES.map((f) => [f.id, f]));
const FAMILY_LOOKUP = new Map();
for (const family of TOOL_FAMILIES) {
  FAMILY_LOOKUP.set(family.id.toLowerCase(), family.id);
  for (const alias of family.aliases ?? []) {
    FAMILY_LOOKUP.set(alias.toLowerCase(), family.id);
  }
}

/**
 * Core tools that default to `"always"` so a new user never needs to tune tool settings.
 * Families in `DEFAULT_OFF_FAMILIES` default to `"off"` until enabled on the host or per bot.
 * Everything else defaults to `"deferred"` ("On demand").
 */
export const DEFAULT_OFF_FAMILIES = new Set(["payments"]);
// An existing Teamwork family preference did not grant access to another chat's live work.
const LIVE_WORK_TOOLS = new Set(["active_work", "work_interject"]);

/** Automatic host-level default reason recorded when connecting Stripe Link turns payments on demand. */
export const LINK_WALLET_AUTO_REASON = "link-wallet";

export const DEFAULT_ALWAYS_TOOLS = new Set([
  "memory_read",
  "memory_save",
  "memory_forget",
  "memory_search",
  "memory_explain",
  // The people INDEX in the prompt points to people_read for a full page; people_search and
  // people_update load on demand to keep every request's tool list within its budget.
  "people_read",
  "proactive_rule",
  "proactive_trace",
  "wiki_search",
  "wiki_read",
  "note_list",
  "note_add",
  "note_resolve",
  "session_search",
  "how_to_botkins",
  "ask_user",
  "ask_person",
  "react",
  "emote",
  "render_ui",
  "render_card",
  "side_pane_show",
  "ask_teammate",
  "subagent_run",
  "task_create",
  "task_list",
]);

/** Static fallback map from known tool name -> canonical family ID. */
export const KNOWN_TOOL_FAMILIES = new Map([
  // memory
  ["memory_read", "memory"],
  ["memory_save", "memory"],
  ["memory_forget", "memory"],
  ["memory_search", "memory"],
  ["memory_explain", "memory"],
  // profile
  ["profile_read", "profile"],
  ["profile_write", "profile"],
  ['orchestration_rules', 'profile'],
  ['orchestration_rule_set', 'profile'],
  ["proactive_rule", "profile"],
  ["proactive_trace", "profile"],
  ["resolve_location", "profile"],
  // people
  ["people_read", "people"],
  ["people_search", "people"],
  ["people_update", "people"],
  // wiki
  ["wiki_search", "wiki"],
  ["wiki_read", "wiki"],
  ["wiki_write", "wiki"],
  ["wiki_edit", "wiki"],
  ["wiki_organize", "wiki"],
  // A channel's guests (desktop/guests.mjs)
  ["guest_links", "projects"],
  ["guest_invite", "projects"],
  ["guest_change", "projects"],
  // notes
  ["note_list", "notes"],
  ["note_add", "notes"],
  ["note_resolve", "notes"],
  // sessions
  ["session_search", "sessions"],
  ["session_read", "sessions"],
  // help
  ["how_to_botkins", "help"],
  // usage
  ["usage_report", "usage"],
  ["ask_user", "help"],
  ["ask_person", "help"],
  // reactions
  ["react", "reactions"],
  ["emote", "reactions"],
  // projects
  ["project_info", "projects"],
  ["todo_list", "projects"],
  ["shared_todos", "board"],
  ["todo_add", "projects"],
  ["todo_update", "projects"],
  ["channel_goals", "projects"],
  ["channel_goal", "projects"],
  ["update_plan", "projects"],
  // tasks
  ["task_create", "tasks"],
  ["task_list", "tasks"],
  ["task_inbox", "tasks"],
  ["task_update", "tasks"],
  ["task_interject", "tasks"],
  // teamwork
  ["ask_teammate", "teamwork"],
  ["inbox_send", "teamwork"],
  ["inbox_status", "teamwork"],
  ["inbox_cancel", "teamwork"],
  ["inbox_reply", "teamwork"],
  ["inbox_attachment", "teamwork"],
  ["inbox_project", "teamwork"],
  ["active_work", "teamwork"],
  ["work_interject", "teamwork"],
  ["list_host_teammates", "teamwork"],
  ["list_node_hosts", "teamwork"],
  ["list_node_files", "teamwork"],
  ["node_read_file", "teamwork"],
  ["node_write_file", "teamwork"],
  ["node_mkdir", "teamwork"],
  ["node_move_file", "teamwork"],
  ["node_delete_file", "teamwork"],
  ["node_stat_file", "teamwork"],
  ["node_search_files", "teamwork"],
  ["node_exec", "teamwork"],
  ["node_which", "teamwork"],
  ["node_computer_apps", "teamwork"],
  ["node_computer_observe", "teamwork"],
  ["node_computer_act", "teamwork"],
  ["node_computer_sequence", "teamwork"],
  ["node_computer_task", "teamwork"],
  ["node_screen_info", "teamwork"],
  ["node_screen_capture", "teamwork"],
  ["node_screen_input", "teamwork"],
  ["node_notify", "teamwork"],
  // subagents
  ["subagent_run", "subagents"],
  ["subagent_status", "subagents"],
  ["subagent_wait", "subagents"],
  ["subagent_stop", "subagents"],
  // a2ui
  ["render_ui", "a2ui"],
  ["a2ui_respond", "a2ui"],
  ["recipe_library", "a2ui"],
  // panels
  ["today_list", "panels"],
  ["space_list", "panels"],
  ["today_publish", "panels"],
  ["today_db_query", "panels"],
  ["today_db_exec", "panels"],
  ["render_card", "panels"],
  ["render_widget", "panels"],
  ["today_routine", "panels"],
  ["today_remove", "panels"],
  // sidepane
  ["side_pane_show", "sidepane"],
  ["side_pane_web", "sidepane"],
  ["side_pane_update", "sidepane"],
  ["side_pane_close", "sidepane"],
  ["side_pane_list", "sidepane"],
  // board
  ["board_post", "board"],
  ["board_list", "board"],
  ["board_search_headlines", "board"],
  ["board_update", "board"],
  ["feed_brief_get", "board"],
  ["feed_brief_update", "board"],
  ["follow_up_commit", "board"],
  // apps
  ["show_app", "apps"],
  ["update_app", "apps"],
  // claudeArtifacts
  ["claude_artifact", "claudeArtifacts"],
  ["generate_image", "images"],
  // routines
  ["routine_list", "routines"],
  ["routine_notify_targets", "routines"],
  ["routine_notify", "routines"],
  ["routine_create", "routines"],
  ["routine_update", "routines"],
  ["routine_pause", "routines"],
  ["routine_resume", "routines"],
  ["routine_delete", "routines"],
  // workflows
  ["workflow_answer", "workflows"],
  ["workflow_list", "workflows"],
  ["workflow_get", "workflows"],
  ["workflow_create", "workflows"],
  ["workflow_update", "workflows"],
  ["workflow_run", "workflows"],
  ["workflow_inbox", "workflows"],
  ["workflow_pause", "workflows"],
  ["workflow_resume", "workflows"],
  ["workflow_delete", "workflows"],
  // computerUse
  ["computer_apps", "computerUse"],
  ["computer_observe", "computerUse"],
  ["computer_act", "computerUse"],
  ["computer_sequence", "computerUse"],
  ["computer_task", "computerUse"],
  ["computer_desktop", "computerUse"],
  // simulators
  ["simulator_list", "simulators"],
  ["simulator_open", "simulators"],
  ["simulator_screenshot", "simulators"],
  ["simulator_input", "simulators"],
  ["simulator_close", "simulators"],
  // composio
  ["request_app_connection", "composio"],
  ["withdraw_app_connection", "composio"],
  // secureInputs
  ["request_secure_input", "secureInputs"],
  ["use_secure_input", "secureInputs"],
  ["find_saved_credentials", "secureInputs"],
  ["use_credential", "secureInputs"],
  ["find_verification_code", "secureInputs"],
  ["use_verification_code", "secureInputs"],
  // payments
  ["payment_request", "payments"],
  ["payment_profile", "payments"],
  ["payment_status", "payments"],
  ["payment_cancel", "payments"],
  ["payment_fill", "payments"],
  // plugins
  ["search_plugins", "plugins"],
  ["propose_plugin", "plugins"],
  // hooks (desktop/hook-tools.mjs)
  ["hook_list", "hooks"],
  ["hook_runs", "hooks"],
  ["hook_add", "hooks"],
  ["hook_update", "hooks"],
  ["hook_test", "hooks"],
  ["hook_disable", "hooks"],
  ["hook_delete", "hooks"],
  // scriptCommands
  ["script_command_list", "scriptCommands"],
  ["script_command_create", "scriptCommands"],
  // updates
  ["check_app_update", "updates"],
  ["install_app_update", "updates"],
]);

/** Tools that belong to the helper-chat records group (subject to read-only cuts below). */
const HELPER_RECORD_FAMILIES = new Set(["projects", "wiki", "notes", "sessions", "help", "usage"]);
const DISPATCH_CONTEXT_READS = new Set(["memory_read", "memory_search", "memory_explain", "profile_read", "people_read", "people_search"]);

/** Tools omitted in unattended runs (helper, panel refresh, routine, task, workflow). */
const UNATTENDED_DENIED_TOOLS = new Set([
  "shared_todos",
  "memory_save",
  "memory_forget",
  "profile_write",
  'orchestration_rule_set',
  "proactive_rule",
  "proactive_trace",
  "wiki_write",
  "wiki_edit",
  "wiki_organize",
  "ask_user",
  "ask_person",
  // mac interact tools
  "imessage_send",
  "imessage_tapback",
  "imessage_send_rich",
  "imessage_edit",
  "imessage_unsend",
  "imessage_mark_read",
  "mail_send",
  "mail_mark_read",
  // phone interact tools
  "phone_reminder_create",
  "phone_reminder_update",
  "phone_reminder_delete",
  "phone_calendar_create_event",
  "phone_calendar_update_event",
  "phone_calendar_delete_event",
  "phone_contacts_create",
  "phone_contacts_update",
  "phone_health_log",
  "phone_photos_save",
  "phone_music_play",
  "phone_music_control",
  "phone_music_create_playlist",
  "phone_music_add_playlist",
  "phone_music_add_library",
  "phone_mail_compose",
  // browser code-exec / raw CDP tools
  "browser_eval",
  "browser_cdp",
]);

/** Families omitted completely in unattended runs (helper, panel refresh, routine, task, workflow). */
const UNATTENDED_DENIED_FAMILIES = new Set(["plugins", "hooks", "scriptCommands", "secureInputs", "payments", "merchant"]);

/** Families omitted in helper, panel refresh, routine, or task runs (allowed in interactive workflow agent turns only if module allows). */
const NON_INTERACTIVE_DENIED_FAMILIES = new Set(["updates", "sidepane", "reactions", "payments", "merchant"]);

/** Families omitted in panel refresh turns (`run.panelId`). */
const PANEL_REFRESH_DENIED_FAMILIES = new Set([
  "board",
  "apps",
  "claudeArtifacts",
  "composio",
  "reactions",
  "sidepane",
  "tasks",
  "teamwork",
  "subagents",
  "a2ui",
  "routines",
  "updates",
  "secureInputs",
  "payments",
  "scriptCommands",
  "hooks",
  "plugins",
  "notes",
  "browser",
]);

const PANEL_REFRESH_DENIED_TOOLS = new Set(["render_card", "today_routine", "today_remove", "ask_user", "ask_person"]);

/** Tools restricted to the host owner (denied in member turns). */
const OWNER_ONLY_FAMILIES = new Set(["memory", "profile", "people", "notes", "scriptCommands", "hooks", "browser", "computerUse", "claudeArtifacts", "payments", "merchant"]);
const OWNER_ONLY_TOOLS = new Set([
  "task_inbox",
  "workflow_inbox",
  "find_saved_credentials",
  "use_credential",
  "find_verification_code",
  "use_verification_code",
  "list_host_teammates",
  "list_node_hosts",
  "list_node_files",
  "node_read_file",
  "node_write_file",
  "node_mkdir",
  "node_move_file",
  "node_delete_file",
  "node_stat_file",
  "node_search_files",
  "node_exec",
  "node_which",
  "node_computer_apps",
  "node_computer_observe",
  "node_computer_act",
  "node_computer_sequence",
  "node_computer_task",
  "node_screen_info",
  "node_screen_capture",
  "node_screen_input",
  "node_notify",
]);

// Only named tools may run on another agent's behalf. In particular, board jobs, edits,
// automation and remote workers cannot carry this restriction to their eventual turns.
// The remaining role, helper and per-bot checks below can only narrow this list.
const INBOX_TURN_TOOLS = new Set(["inbox_reply", "inbox_attachment", "inbox_project", "wiki_read", "wiki_search", "task_list", "workflow_list", "workflow_get", "ask_teammate", "how_to_botkins", "update_plan", "emote"]);
const EXTERNAL_AGENT_TOOLS = new Set([
  "how_to_botkins", "ask_person", "ask_user", "emote", "react", "update_plan",
  "memory_read", "memory_search", "memory_explain", "people_read", "people_search",
  "wiki_read", "wiki_search", "session_search", "session_read", "note_list",
  "project_info", "todo_list", "thread_status", "thread_start", "task_list",
  "routine_list", "workflow_list", "workflow_get", "ask_teammate", "subagent_run",
]);

const MCP_SERVER_FAMILY_RE = /^mcp:([a-z0-9][a-z0-9_-]{0,63})$/i;

/** Stable lowercase slug for an MCP server name, matching `mcp-apps.mjs:proxyPrefix`. */
export function mcpServerSlug(serverName) {
  const clean = String(serverName ?? "")
    .trim()
    .replace(/[^A-Za-z0-9_-]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .toLowerCase();
  return (clean || "x").slice(0, 64);
}

/** Canonical tool family ID for an MCP server (`"composio"` for Composio, `"mcp:<slug>"` otherwise). */
export function mcpServerFamilyId(serverName) {
  const raw = String(serverName ?? "").trim();
  if (!raw) return "mcp";
  if (raw.toLowerCase() === "composio") return "composio";
  return `mcp:${mcpServerSlug(raw)}`;
}

/** Whether `family` is a per-server MCP family ID (`"mcp:<slug>"`). */
export function isMcpServerFamily(family) {
  return typeof family === "string" && MCP_SERVER_FAMILY_RE.test(family.trim());
}

/** Extract the normalized server slug from a `"mcp:<slug>"` family ID, or null. */
export function mcpServerSlugFromFamily(family) {
  if (typeof family !== "string") return null;
  const match = MCP_SERVER_FAMILY_RE.exec(family.trim());
  return match ? match[1].toLowerCase() : null;
}

/** Resolve a canonical family ID from a name, alias, or `mcp:<server>` family, or null if unknown. */
export function normalizeFamilyId(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  const builtIn = FAMILY_LOOKUP.get(trimmed.toLowerCase());
  if (builtIn) return builtIn;
  if (/^mcp:/i.test(trimmed)) {
    const rest = trimmed.slice(4).trim();
    if (!rest) return null;
    if (rest.toLowerCase() === "composio") return "composio";
    const slug = mcpServerSlug(rest);
    return /^[a-z0-9][a-z0-9_-]{0,63}$/.test(slug) ? `mcp:${slug}` : null;
  }
  return null;
}

/** Validate a tool policy setting ("always" | "deferred" | "off"), returning null if invalid. */
export function normalizeToolSetting(value) {
  if (typeof value !== "string") return null;
  const low = value.trim().toLowerCase();
  if (low === "on demand" || low === "on-demand" || low === "ondemand") return "deferred";
  return SETTING_SET.has(low) ? low : null;
}

/** Determine the canonical family ID for a tool name (optionally using a tool object or catalog map). */
export function familyForTool(toolName, toolObj = null, catalogMap = null) {
  if (toolObj?.family) {
    const normalized = normalizeFamilyId(toolObj.family);
    if (normalized) return normalized;
    return toolObj.family;
  }
  const name = typeof toolName === "string" ? toolName : toolObj?.name ?? "";
  if (!name) return "other";
  if (catalogMap) {
    const entry = catalogMap instanceof Map ? catalogMap.get(name) : catalogMap[name];
    if (entry?.family) return entry.family;
  }
  const known = KNOWN_TOOL_FAMILIES.get(name);
  if (known) return known;
  if (name.startsWith("phone_")) return "phone";
  if (name.startsWith("imessage_") || name.startsWith("mail_")) return "mac";
  if (name.startsWith("payment_")) return "payments";
  if (name.startsWith("merchant_")) return "merchant";
  if (name.startsWith("browser_")) return "browser";
  if (name.startsWith("computer_")) return "computerUse";
  if (name.startsWith("simulator_")) return "simulators";
  if (name.startsWith("routine_")) return "routines";
  if (name.startsWith("workflow_")) return "workflows";
  if (name.startsWith("side_pane_")) return "sidepane";
  if (name.startsWith("board_")) return "board";
  if (name.startsWith("task_")) return "tasks";
  if (name.startsWith("subagent_")) return "subagents";
  if (name.startsWith("node_")) return "teamwork";
  if (name.startsWith("wiki_")) return "wiki";
  if (name.startsWith("memory_")) return "memory";
  if (name.startsWith("profile_")) return "profile";
  if (name.startsWith("people_")) return "people";
  if (name.startsWith("note_")) return "notes";
  if (name.startsWith("todo_") || name.startsWith("project_")) return "projects";
  if (name.startsWith("composio__")) return "composio";
  if (name.includes("__")) return mcpServerFamilyId(name.slice(0, name.indexOf("__")));
  return "other";
}

/** Return the shipped default setting for a tool ("off" for opt-in families, "always" for core tools, "deferred" otherwise). */
export function defaultSettingForTool(toolName, family = familyForTool(toolName)) {
  if (DEFAULT_OFF_FAMILIES.has(family) || LIVE_WORK_TOOLS.has(toolName)) return "off";
  return DEFAULT_ALWAYS_TOOLS.has(toolName) ? "always" : "deferred";
}

/** Return the shipped default setting for a tool family ("off" for opt-in families, "deferred" otherwise). */
export function defaultSettingForFamily(family) {
  const fam = normalizeFamilyId(family) ?? family;
  return DEFAULT_OFF_FAMILIES.has(fam) ? "off" : "deferred";
}

/** Empty normalized host-level family defaults object. */
export function emptyHostPolicy() {
  return { families: {} };
}

/**
 * Normalize a raw host-level family policy object `{ families: { [familyId]: { setting, auto, reason, updatedAt } } }`.
 * `auto: true` marks a host default set automatically (for example when Link connects),
 * so explicit owner choices (`auto: false`) are never overwritten or reverted.
 */
export function normalizeHostPolicy(raw) {
  const out = emptyHostPolicy();
  if (!raw || typeof raw !== "object") return out;
  const families = raw.families && typeof raw.families === "object" ? raw.families : raw;
  for (const [k, v] of Object.entries(families)) {
    const fam = normalizeFamilyId(k);
    if (!fam) continue;
    if (typeof v === "string") {
      const setting = normalizeToolSetting(v);
      if (setting) out.families[fam] = { setting, auto: false, reason: null, updatedAt: 0 };
      continue;
    }
    if (!v || typeof v !== "object") continue;
    const setting = normalizeToolSetting(v.setting);
    if (!setting) continue;
    const auto = v.auto === true;
    const reason = auto && typeof v.reason === "string" && v.reason.trim() ? v.reason.trim() : null;
    const updatedAt = Number(v.updatedAt) || 0;
    out.families[fam] = { setting, auto, reason, updatedAt };
  }
  return out;
}

/** Resolve the host-level default for one tool family, including whether it was set automatically. */
export function resolveHostFamilySetting(hostPolicy, family) {
  const fam = normalizeFamilyId(family) ?? String(family ?? "").trim();
  const normalized = normalizeHostPolicy(hostPolicy);
  const entry = normalized.families[fam] ?? null;
  const shipped = defaultSettingForFamily(fam);
  if (entry) {
    return {
      family: fam,
      setting: entry.setting,
      explicitSetting: entry.setting,
      source: "host",
      auto: entry.auto === true,
      reason: entry.auto === true ? entry.reason ?? null : null,
      defaultSetting: shipped,
    };
  }
  return {
    family: fam,
    setting: shipped,
    explicitSetting: null,
    source: "default",
    auto: false,
    reason: null,
    defaultSetting: shipped,
  };
}

/** Empty normalized policy object for one bot. */
export function emptyBotPolicy() {
  return { families: {}, tools: {} };
}

/** Normalize a raw per-bot policy object `{ families, tools }`. */
export function normalizeBotPolicy(raw) {
  const out = emptyBotPolicy();
  if (!raw || typeof raw !== "object") return out;
  if (raw.families && typeof raw.families === "object") {
    for (const [k, v] of Object.entries(raw.families)) {
      const fam = normalizeFamilyId(k);
      const setting = normalizeToolSetting(v);
      if (fam && setting) out.families[fam] = setting;
    }
  }
  if (raw.tools && typeof raw.tools === "object") {
    for (const [k, v] of Object.entries(raw.tools)) {
      const name = typeof k === "string" ? k.trim() : "";
      const setting = normalizeToolSetting(v);
      if (name && setting) out.tools[name] = setting;
    }
  }
  return out;
}

/**
 * Resolve a bot's own configured setting for one tool (without turn-kind cuts).
 * Precedence:
 *   - Built-in families: per-tool override > bot family override > host family default > shipped default.
 *   - Per-server MCP families (`mcp:<slug>`): per-tool override > bot server family override >
 *     bot `"mcp"` family override > host server family default > host `"mcp"` family default > shipped default.
 */
export function resolveBotToolSetting(policy, toolName, family = familyForTool(toolName), hostPolicy = null) {
  if (LIVE_WORK_TOOLS.has(toolName)) {
    if (hostPolicy?.families?.teamwork?.setting === "off") return { setting: "off", source: "host", auto: false, reason: null };
    if (policy?.families?.teamwork === "off") return { setting: "off", source: "family", auto: false, reason: null };
    if (!SETTING_SET.has(policy?.tools?.[toolName])) return { setting: "off", source: "default", auto: false, reason: null };
  }
  const toolOverride = policy?.tools?.[toolName];
  if (SETTING_SET.has(toolOverride)) return { setting: toolOverride, source: "tool", auto: false, reason: null };
  const familyOverride = policy?.families?.[family];
  if (SETTING_SET.has(familyOverride)) return { setting: familyOverride, source: "family", auto: false, reason: null };
  if (isMcpServerFamily(family)) {
    const mcpOverride = policy?.families?.mcp;
    if (SETTING_SET.has(mcpOverride)) return { setting: mcpOverride, source: "family", auto: false, reason: null };
  }
  const hostEntry = hostPolicy?.families?.[family];
  if (hostEntry && SETTING_SET.has(hostEntry.setting)) {
    const auto = hostEntry.auto === true;
    return {
      setting: hostEntry.setting,
      source: "host",
      auto,
      reason: auto && typeof hostEntry.reason === "string" ? hostEntry.reason : null,
    };
  }
  if (isMcpServerFamily(family)) {
    const hostMcp = hostPolicy?.families?.mcp;
    if (hostMcp && SETTING_SET.has(hostMcp.setting)) {
      const auto = hostMcp.auto === true;
      return {
        setting: hostMcp.setting,
        source: "host",
        auto,
        reason: auto && typeof hostMcp.reason === "string" ? hostMcp.reason : null,
      };
    }
  }
  return { setting: defaultSettingForTool(toolName, family), source: "default", auto: false, reason: null };
}

/**
 * Resolve the effective policy for an entire MCP server (for example `"HiveAttic"` or `"Home_Assistant"`).
 * Precedence: bot per-server family > bot `"mcp"` family > host per-server family > host `"mcp"` family > `"deferred"`.
 */
export function resolveMcpServerSetting(policy, serverName, hostPolicy = null) {
  const family = mcpServerFamilyId(serverName);
  const resolved = resolveBotToolSetting(policy, "", family, hostPolicy);
  return { family, ...resolved };
}

/**
 * Check whether the turn kind, member role (`team-turn.mjs:turnAccess`), or channel profile
 * denies `toolName` even if the bot's setting is `"always"`.
 */
export function isDeniedByTurn(context, bot, chat, run, task, toolName, family = familyForTool(toolName)) {
  const access = context?.accessForTurn
    ? context.accessForTurn(chat, task)
    : turnAccess(task?.author ?? (chat?.createdBy ? { memberId: chat.createdBy } : null), context?.teamOf?.());

  const isHelper = !!chat?.helper;
  const isSubagent = !!chat?.subagent;
  const isPanelRefresh = !!run?.panelId;
  const isRoutine = run?.scheduleId != null || !!run?.proactive || !!run?.recovery?.proactiveCheck;
  const isTask = !!run?.taskId;
  const isWorkflow = !!run?.workflowRunId;
  const isChannel = !!chat?.channel;

  // A peer receives text, not the temporary turn's cards, apps or Studio tabs.
  // Apply this at the shared policy boundary so deferred calls see the same tools.
  if (chat?.hostDispatch && (family === "sidepane" || toolName === "show_app" || toolName === "render_ui" || toolName === "render_card")) return true;
  const unattended = isHelper || isPanelRefresh || isRoutine || isTask || isWorkflow || !!run?.inbox?.unattended;

  // This includes discovery. A read-only classification never authorizes a background Home request.
  if (PHONE_SOURCE_BY_TOOL.get(toolName) === "homekit" && (unattended || isSubagent || task?.subagent || task?.recovering ||
      task?.unattended || task?.readOnlyWorker || run?.upkeep || run?.reaction || run?.widgetId || run?.routineId || run?.workflowId ||
      isRoutineChat(chat) || !isPrivateChatOf(context, chat, turnPerson(chat, task)))) return true;

  if (PHONE_SOURCE_BY_TOOL.get(toolName) === "alarms" &&
      (unattended || run?.upkeep || run?.reaction || task?.subagent || isRoutineChat(chat) || !isPrivateChatOf(context, chat, turnPerson(chat, task)))) return true;

  // A verified same-owner dispatch may read the destination bot's personal context.
  // `resolve_location` sits under Profile for settings, but reads the turn person's own device (checked below).
  if ((family === "memory" || family === "profile" || family === "people") && toolName !== "resolve_location") {
    if (context?.chatPeople && chat) {
      if (!canReadPersonalContext(context, chat, task)) return true;
      if (chat.hostDispatch && !DISPATCH_CONTEXT_READS.has(toolName)) return true;
    } else if (access?.member || isChannel || isHelper || isSubagent || isPanelRefresh || !!chat?.temporary || !!chat?.hostDispatch) {
      return true;
    }
  }

  // Channel restrictions
  if (isChannel) {
    if (toolName === "ask_user" || toolName === "ask_person") return true;
    const profile = context?.channels?.toolProfileForChat?.(chat) ?? "restricted";
    if (profile === "restricted" && !RESTRICTED_READ_ONLY_TOOLS.has(toolName)) return true;
  }

  // Member role restrictions (from team-turn.mjs:turnAccess)
  const isMcpFamily = family === "composio" || family === "mcp" || isMcpServerFamily(family);
  if (access?.member) {
    if (!teamToolAllowed(context, chat, task, toolName, family)) return true;
    if ((OWNER_ONLY_FAMILIES.has(family) && toolName !== "resolve_location") || OWNER_ONLY_TOOLS.has(toolName)) return true;
    if (family === "plugins" && !access.plugins) return true;
    if (isMcpFamily && !access.mcp) return true;
  } else {
    if (family === "plugins" && access?.plugins === false) return true;
    if (isMcpFamily && access?.mcp === false) return true;
  }

  if ((run?.inbox || access?.agent || agentOriginOf(task) || agentOriginOf(run)) &&
      (isMcpFamily || family === "plugins" || !(run?.inbox ? INBOX_TURN_TOOLS : EXTERNAL_AGENT_TOOLS).has(toolName))) return true;

  // Helper chat: only record-reading tools
  if (isHelper) {
    if (!HELPER_RECORD_FAMILIES.has(family)) return true;
    // Notes module itself omits all notes tools in helper chats
    if (family === "notes") return true;
  }

  // Subagent child chat: cannot spawn or manage nested subagents
  if (isSubagent && family === "subagents") return true;

  // Panel refresh (`run.panelId`)
  if (isPanelRefresh) {
    if (PANEL_REFRESH_DENIED_FAMILIES.has(family)) return true;
    if (PANEL_REFRESH_DENIED_TOOLS.has(toolName)) return true;
    if (family === "workflows" && !(toolName === "workflow_answer" && run?.workflowRunId && run?.workflowNodeId)) return true;
  }

  // Unattended turns (helper, panel refresh, routine, task, workflow)
  if (unattended) {
    // Narrow exception: an owner-configured workflow step with attached credentials may use
    // ONLY use_credential and find_saved_credentials (never request_secure_input,
    // use_secure_input, or payments). Routines, tasks, panels, helpers, and workflow steps without
    // attached credentials stay denied.
    const allowWorkflowCredentialTool =
      isWorkflow &&
      !isHelper &&
      !isPanelRefresh &&
      !isRoutine &&
      !isTask &&
      Array.isArray(run?.workflowCredentials) &&
      run.workflowCredentials.length > 0 &&
      (toolName === "use_credential" || toolName === "find_saved_credentials");
    if (!allowWorkflowCredentialTool) {
      if (UNATTENDED_DENIED_TOOLS.has(toolName)) return true;
      if (UNATTENDED_DENIED_FAMILIES.has(family)) return true;
    }
  }

  // Helper, panel, routine, or task turns (non-interactive)
  if (isHelper || isPanelRefresh || isRoutine || isTask) {
    if (NON_INTERACTIVE_DENIED_FAMILIES.has(family)) return true;
  }

  // Routines and proactive checks never get on-device phone tools (neither reads nor writes),
  // so scheduled and proactive jobs never ask the person to open their phone.
  if ((isRoutine || isRoutineChat(chat)) && family === "phone") return true;

  // Routines and tasks cannot create new routines (prevents self-multiplying schedules)
  if ((isRoutine || isTask) && toolName === "routine_create") return true;

  // A reaction is not a request to run a script.
  if (run?.reaction && family === "scriptCommands") return true;

  // Location resolves for the turn's person from their own device, only in a chat they alone are in.
  if ((toolName === "resolve_location" || toolName === "phone_location") && !isPrivateChatOf(context, chat, turnPerson(chat, task))) return true;
  // Fresh phone location reads never run in unattended, routine, proactive, task, panel, helper, or workflow turns.
  if (
    toolName === "phone_location" &&
    (isRoutine || run?.panelId || run?.taskId || run?.workflowRunId || chat?.helper || isRoutineChat(chat))
  ) {
    return true;
  }

  // Agent payments are strictly restricted to interactive, private owner chats.
  // Deny in reaction/proactive/proactiveCheck turns, all channel chats (including standard profile),
  // subagent chats, temporary chats, and shared/multi-person chats (fail-closed).
  if (family === "payments" || family === "merchant") {
    if (chat?.hostDispatch || run?.routineId || run?.workflowId || task?.subagent) return true;
    if (run?.reaction || isRoutine) return true;
    if (isChannel || isSubagent || chat?.temporary) return true;
    if (typeof context?.peopleOf === "function") {
      try {
        const people = context.peopleOf(chat?.id);
        if (!people || !Array.isArray(people.invited) || people.invited.length !== 0) return true;
      } catch {
        return true;
      }
    }
  }

  return false;
}

/** Validate a routine or Space connector scope level ("inherit" | "off" | "read" | "write"), or null if invalid. */
export function normalizeScopeLevel(value) {
  if (value === null || value === undefined || value === "") return "inherit";
  if (typeof value !== "string") return null;
  const low = value.trim().toLowerCase();
  if (low === "inherit" || low === "default" || low === "unset") return "inherit";
  return STORED_SCOPE_SET.has(low) ? low : null;
}

/**
 * Normalize a routine or Space scope target: a granular connector (`mac_imessage`, `mac_mail`,
 * `phone_calendar`, `composio:<toolkit>`, `mcp:<slug>`) or any canonical tool family ID.
 */
export function normalizeScopeTarget(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 100) return null;
  const lower = trimmed.toLowerCase();
  if (CONNECTOR_TARGET_MAP.has(lower)) return lower;
  const comp = COMPOSIO_CONNECTOR_RE.exec(trimmed);
  if (comp) {
    const slug = normalizeToolkitSlug(comp[1]);
    return slug ? `composio:${slug}` : null;
  }
  return normalizeFamilyId(trimmed);
}

/** Return the parent family for a scope target (e.g. `mac_mail` -> `mac`, `composio:gmail` -> `composio`). */
export function parentFamilyForScopeTarget(target) {
  const norm = normalizeScopeTarget(target);
  if (!norm) return null;
  if (CONNECTOR_TARGET_MAP.has(norm)) return CONNECTOR_TARGET_MAP.get(norm).family;
  if (norm.startsWith("composio:")) return "composio";
  if (isMcpServerFamily(norm)) return "mcp";
  return norm;
}

/**
 * Sanitize a persisted `{ [scopeId]: { [target]: { scope, updatedAt } } }` map so trust-scope records
 * contain ONLY IDs, valid scope levels (`off` | `read` | `write`), and timestamps (Spec §6.5, §9).
 */
export function sanitizeScopePolicyMap(raw) {
  const out = {};
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return out;
  for (const [rawId, targets] of Object.entries(raw)) {
    const scopeId = typeof rawId === "string" ? rawId.trim() : "";
    if (!scopeId || scopeId.length > 160 || !targets || typeof targets !== "object" || Array.isArray(targets)) continue;
    const cleanTargets = {};
    for (const [rawTarget, entry] of Object.entries(targets)) {
      const target = normalizeScopeTarget(rawTarget);
      if (!target) continue;
      const rawScope = typeof entry === "string" ? entry : entry?.scope;
      const scope = STORED_SCOPE_SET.has(String(rawScope ?? "").trim().toLowerCase())
        ? String(rawScope).trim().toLowerCase()
        : null;
      if (!scope) continue;
      const updatedAt = Number.isFinite(Number(entry?.updatedAt)) && Number(entry?.updatedAt) > 0
        ? Math.floor(Number(entry.updatedAt))
        : 0;
      cleanTargets[target] = { scope, updatedAt };
    }
    if (Object.keys(cleanTargets).length) out[scopeId] = cleanTargets;
  }
  return out;
}

/** Extract the raw upstream operation name, stripping any `<server>__` proxy display prefix. */
export function rawMcpOperationName(rawName, toolObj = null) {
  const metaOp = typeof toolObj?.sourceMeta?.operation === "string" ? toolObj.sourceMeta.operation.trim() : "";
  if (metaOp) return metaOp;
  const s = typeof rawName === "string" ? rawName.trim() : String(toolObj?.name ?? "").trim();
  const sep = s.indexOf("__");
  return sep > 0 ? s.slice(sep + 2) : s;
}

/** Extract the Composio toolkit slug from a Composio operation name or proxy name (e.g. `GMAIL_SEND_EMAIL` or `work_apps__GMAIL_SEND_EMAIL` -> `gmail`). */
export function composioToolkitFromSlug(rawName, toolObj = null) {
  const stripped = rawMcpOperationName(rawName, toolObj);
  if (!stripped) return "";
  const upper = stripped.toUpperCase();
  if (COMPOSIO_META_TOOLS.has(upper) || upper.startsWith("COMPOSIO_")) return "";
  const idx = stripped.indexOf("_");
  const prefix = idx > 0 ? stripped.slice(0, idx) : stripped;
  return normalizeToolkitSlug(prefix);
}

/**
 * Canonical scope targets for an MCP server (shared across workspace routing and tool dispatch).
 * Includes `composio` (when Composio), `mcp:<server>` (the server's own family), and parent `mcp`.
 */
export function scopeTargetsForMcpServer(server, { isComposio = false } = {}) {
  const targets = [];
  const add = (key) => {
    const norm = normalizeScopeTarget(key);
    if (norm && !targets.includes(norm)) targets.push(norm);
  };
  const name = typeof server === "string" ? server : server?.name;
  const serverFam = name ? mcpServerFamilyId(name) : null;
  if (isComposio || serverFam === "composio") add("composio");
  if (serverFam) add(serverFam);
  add("mcp");
  return targets;
}

/**
 * Ordered list of canonical scope target keys that apply to `toolName`
 * (from most specific connector/toolkit to server family and parent `mcp` family).
 */
export function scopeTargetsForTool(toolName, toolObj = null, catalogMap = null) {
  const name = typeof toolName === "string" ? toolName.trim() : String(toolObj?.name ?? "").trim();
  const family = familyForTool(name, toolObj, catalogMap);
  const targets = [];
  const add = (key) => {
    const norm = normalizeScopeTarget(key);
    if (norm && !targets.includes(norm)) targets.push(norm);
  };
  const metaConnector = typeof toolObj?.sourceMeta?.connector === "string" ? toolObj.sourceMeta.connector.trim().toLowerCase() : "";
  if (metaConnector) add(metaConnector);
  if (name.startsWith("imessage_")) add("mac_imessage");
  else if (name.startsWith("mail_")) add("mac_mail");
  else if (PHONE_SOURCE_BY_TOOL.has(name)) add(`phone_${PHONE_SOURCE_BY_TOOL.get(name)}`);
  else if (name.startsWith("phone_")) {
    const source = name.slice("phone_".length).split("_")[0];
    if (source) add(`phone_${source}`);
  }
  const isComposioTool =
    family === "composio" ||
    toolObj?.sourceMeta?.kind === "composio" ||
    toolObj?.sourceMeta?.isComposio === true ||
    name.startsWith("composio__");
  if (isComposioTool) {
    const slug = composioToolkitFromSlug(name, toolObj);
    if (slug) add(`composio:${slug}`);
    add("composio");
  }
  const serverFam = typeof toolObj?.sourceMeta?.serverFamily === "string" ? toolObj.sourceMeta.serverFamily : null;
  if (serverFam) add(serverFam);
  if (family) add(family);
  if (isMcpServerFamily(family) || isComposioTool || toolObj?.sourceMeta?.kind === "mcp" || (serverFam && isMcpServerFamily(serverFam))) {
    add("mcp");
  }
  return targets;
}

/**
 * Fail-closed read-only classification for routine/Space `read` scope enforcement.
 * Only explicitly verified read-only tools return true. Unknown or unannotated tools default to write (false).
 */
export function isToolVerifiedReadOnly(toolName, toolObj = null, catalogMap = null) {
  const name = typeof toolName === "string" ? toolName.trim() : String(toolObj?.name ?? "").trim();
  if (!name) return false;
  const family = familyForTool(name, toolObj, catalogMap);
  const isMcp = family === "mcp" || family === "composio" || isMcpServerFamily(family) || name.includes("__");

  // MCP tools (including Composio proxy tools) MUST have explicit MCP annotations.readOnlyHint === true
  // and must not be marked destructive. Unannotated MCP tools default to write (fail-closed).
  if (isMcp) {
    const bareUpper = rawMcpOperationName(name, toolObj).toUpperCase();
    // `COMPOSIO_MULTI_EXECUTE_TOOL` is a batch dispatcher whose inner slugs are each verified fail-closed
    // individually at dispatch via `evaluateComposioMultiExecuteScopes` before any upstream call runs.
    if (bareUpper === "COMPOSIO_MULTI_EXECUTE_TOOL" && toolObj?.__composioOuterDispatchCheck === true) {
      return true;
    }
    if (toolObj?.annotations && typeof toolObj.annotations === "object") {
      return toolObj.annotations.readOnlyHint === true && toolObj.annotations.destructiveHint !== true;
    }
    if (catalogMap) {
      const entry = catalogMap instanceof Map ? catalogMap.get(name) : catalogMap[name];
      if (entry?.annotations && typeof entry.annotations === "object") {
        return entry.annotations.readOnlyHint === true && entry.annotations.destructiveHint !== true;
      }
      if (entry?.full_definition_json) {
        try {
          const parsed = JSON.parse(entry.full_definition_json);
          if (parsed?.annotations && typeof parsed.annotations === "object") {
            return parsed.annotations.readOnlyHint === true && parsed.annotations.destructiveHint !== true;
          }
        } catch {}
      }
    }
    // `request_app_connection` is a built-in Composio connect helper, not read-only.
    return false;
  }

  // Built-in / device / Mac tools: check explicit metadata first (respecting explicit `false`).
  if (toolObj?.annotations && typeof toolObj.annotations === "object") {
    if (toolObj.annotations.destructiveHint === true) return false;
    if (typeof toolObj.annotations.readOnlyHint === "boolean") return toolObj.annotations.readOnlyHint === true;
  }
  if (toolObj?.sourceMeta && typeof toolObj.sourceMeta === "object" && typeof toolObj.sourceMeta.readOnly === "boolean") {
    return toolObj.sourceMeta.readOnly === true;
  }
  if (typeof toolObj?.readOnly === "boolean") {
    return toolObj.readOnly === true;
  }
  if (DEVICE_TOOLS.some((d) => d.name === name)) {
    return PHONE_READ_ONLY_TOOLS.has(name);
  }
  if (catalogMap) {
    const entry = catalogMap instanceof Map ? catalogMap.get(name) : catalogMap[name];
    if (typeof entry?.readOnly === "boolean") return entry.readOnly === true;
    if (entry?.full_definition_json) {
      try {
        const parsed = JSON.parse(entry.full_definition_json);
        if (typeof parsed?.readOnly === "boolean") return parsed.readOnly === true;
      } catch {}
    }
  }
  return VERIFIED_READ_ONLY_TOOLS.has(name);
}

/** Resolve the Space ID governing a turn (`chat.spaceId` or `panel.spaceId` via `run.panelId` / `chat.panelId` / `chat.aboutPanelId`). */
export function resolveSpaceIdForTurn(context, chat, run) {
  if (typeof chat?.spaceId === "string" && chat.spaceId.trim()) return chat.spaceId.trim();
  const panelId = run?.panelId || chat?.panelId || chat?.aboutPanelId;
  if (!panelId) return null;
  const panels = context?.state?.panels;
  if (Array.isArray(panels)) {
    const panel = panels.find((p) => p?.id === panelId);
    if (typeof panel?.spaceId === "string" && panel.spaceId.trim()) return panel.spaceId.trim();
  }
  return null;
}

/** Resolve routine scope IDs governing a turn (`chat.id` and `run.scheduleId` when running as a routine). */
export function resolveRoutineIdsForTurn(chat, run) {
  const ids = [];
  const add = (id) => {
    const s = id == null ? "" : String(id).trim();
    if (s && !ids.includes(s)) ids.push(s);
  };
  const routineTurn = run?.scheduleId != null || isRoutineChat(chat);
  if (!routineTurn) return ids;
  if (chat?.id) add(chat.id);
  if (run?.scheduleId != null) add(run.scheduleId);
  if (Array.isArray(chat?.schedules)) {
    for (const sched of chat.schedules) {
      if (sched?.routine && sched.id != null) add(sched.id);
    }
  }
  return ids;
}

function connectorScopes(context, chat, run) {
  const scopes = [];
  const routineIds = resolveRoutineIdsForTurn(chat, run);
  for (const routineId of routineIds) {
    const map = context.getRoutineToolScope
      ? context.getRoutineToolScope(routineId)
      : context.state?.toolPolicies?.routines?.[routineId];
    scopes.push({ source: "routine", scopeId: routineId, map });
  }

  const spaceId = resolveSpaceIdForTurn(context, chat, run);
  if (spaceId) {
    const map = context.getSpaceToolScope
      ? context.getSpaceToolScope(spaceId)
      : context.state?.toolPolicies?.spaces?.[spaceId];
    scopes.push({ source: "space", scopeId: spaceId, map });
  }

  return scopes;
}

/** For one synchronous listing only. Invocations always read the current policies. */
export function listingPolicies(context, bot, chat, run) {
  return {
    bot: context.getBotToolPolicy(bot.id),
    host: context.getHostToolPolicy(),
    scopes: connectorScopes(context, chat, run),
  };
}

/**
 * Resolve the strictest active routine/Space connector scope across all matching targets.
 * Returns `{ scope: "inherit" | "off" | "read" | "write", source: "routine" | "space" | null, scopeId, target }`.
 */
export function resolveEffectiveConnectorScope(context, chat, run, targets, scopes) {
  let best = { scope: "inherit", source: null, scopeId: null, target: null };
  if (!context || !Array.isArray(targets) || !targets.length) return best;

  const consider = (source, scopeId, map) => {
    if (!map || typeof map !== "object") return;
    for (const target of targets) {
      const entry = map[target];
      const level = typeof entry === "string" ? entry : entry?.scope;
      if (!STORED_SCOPE_SET.has(level)) continue;
      if (SCOPE_RANK[level] < SCOPE_RANK[best.scope]) {
        best = { scope: level, source, scopeId, target };
      }
    }
  };

  for (const { source, scopeId, map } of scopes ?? connectorScopes(context, chat, run)) consider(source, scopeId, map);
  return best;
}

/** Check whether Background Sync policy denies this tool in a background turn (narrowing-only, never overridden by scopes). */
export function isDeniedByBackgroundSync(context, chat, run, toolName, family, toolObj = null) {
  if (!context || !isBackgroundTurn(chat, run)) return false;
  const settings = context.state?.settings;
  const name = typeof toolName === "string" ? toolName.trim() : String(toolObj?.name ?? "").trim();
  const metaConnector = typeof toolObj?.sourceMeta?.connector === "string" ? toolObj.sourceMeta.connector.trim().toLowerCase() : "";
  if (metaConnector === "mac_imessage" || name.startsWith("imessage_")) {
    return !isMacSourceAllowedInBackground(settings, "imessage");
  }
  if (metaConnector === "mac_mail" || name.startsWith("mail_")) {
    return !isMacSourceAllowedInBackground(settings, "mail");
  }
  if (family === "composio" || name.startsWith("composio__")) {
    const servers = context.integrations?.servers ?? [];
    const comp = findComposioServer(servers);
    if (comp && !isMcpServerAllowedInBackground(comp)) return true;
    if (composioToolBlockedInBackground(settings, name)) return true;
  }
  if (isMcpServerFamily(family)) {
    const slug = mcpServerSlugFromFamily(family);
    const servers = context.integrations?.servers ?? [];
    const server = servers.find((s) => s?.name && mcpServerSlug(s.name) === slug);
    if (server && !isMcpServerAllowedInBackground(server)) return true;
  }
  return false;
}

/**
 * Return whether the turn has ANY active routine/Space connector scope narrowing targeting Composio
 * (`composio` itself or any `composio:<toolkit>` entry set to `off` or `read`).
 */
export function hasNarrowingComposioScope(context, chat, run) {
  if (!context) return false;
  const checkMap = (map) => {
    if (!map || typeof map !== "object") return false;
    for (const [target, entry] of Object.entries(map)) {
      if (target !== "composio" && !target.startsWith("composio:")) continue;
      const level = typeof entry === "string" ? entry : entry?.scope;
      if (level === "off" || level === "read") return true;
    }
    return false;
  };
  for (const routineId of resolveRoutineIdsForTurn(chat, run)) {
    const map = context.getRoutineToolScope
      ? context.getRoutineToolScope(routineId)
      : context.state?.toolPolicies?.routines?.[routineId];
    if (checkMap(map)) return true;
  }
  const spaceId = resolveSpaceIdForTurn(context, chat, run);
  if (spaceId) {
    const map = context.getSpaceToolScope
      ? context.getSpaceToolScope(spaceId)
      : context.state?.toolPolicies?.spaces?.[spaceId];
    if (checkMap(map)) return true;
  }
  return false;
}

/**
 * Evaluate full policy + routine/Space connector scope narrowing for one tool invocation.
 * Returns `{ setting, allowed, reason, scope, scopeSource, scopeId, scopeTarget, readOnly }`.
 */
export function evaluateToolScopeDecision(
  context,
  bot,
  chat,
  run,
  task,
  toolName,
  { tool = null, allowMultiExecuteOuter = true, listing = null } = {},
) {
  const catalogMap = context?.toolCatalogMap?.() ?? context?.catalogMap ?? null;
  const family = familyForTool(toolName, tool, catalogMap);
  if (isDeniedByTurn(context, bot, chat, run, task, toolName, family)) {
    return {
      setting: "denied",
      allowed: false,
      reason: `Tool "${toolName}" is not allowed in this turn.`,
      scope: "inherit",
      scopeSource: null,
      scopeId: null,
      scopeTarget: null,
      readOnly: isToolVerifiedReadOnly(toolName, tool, catalogMap),
    };
  }
  if (isDeniedByBackgroundSync(context, chat, run, toolName, family, tool)) {
    return {
      setting: "denied",
      allowed: false,
      reason: `Tool "${toolName}" is blocked by Background Sync policy.`,
      scope: "inherit",
      scopeSource: null,
      scopeId: null,
      scopeTarget: null,
      readOnly: isToolVerifiedReadOnly(toolName, tool, catalogMap),
    };
  }
  const botId = typeof bot === "string" ? bot : bot?.id;
  const policy = listing?.bot ?? (botId && context?.getBotToolPolicy ? context.getBotToolPolicy(botId) : emptyBotPolicy());
  const hostPolicy = listing?.host ?? (context?.getHostToolPolicy ? context.getHostToolPolicy() : null);
  const baseline = resolveBotToolSetting(policy, toolName, family, hostPolicy).setting;
  const readOnly = isToolVerifiedReadOnly(toolName, tool, catalogMap);
  if (baseline === "off") {
    return {
      setting: "off",
      allowed: false,
      reason: `Tool "${toolName}" is turned off for this bot.`,
      scope: "inherit",
      scopeSource: null,
      scopeId: null,
      scopeTarget: null,
      readOnly,
    };
  }
  const targets = scopeTargetsForTool(toolName, tool, catalogMap);
  const eff = resolveEffectiveConnectorScope(context, chat, run, targets, listing?.scopes);
  if (eff.scope === "off") {
    const kindLabel = eff.source === "routine" ? "routine" : "Space";
    return {
      setting: "off",
      allowed: false,
      reason: `Tool "${toolName}" is disabled by this ${kindLabel}'s connector scope (${eff.target}: Off).`,
      scope: eff.scope,
      scopeSource: eff.source,
      scopeId: eff.scopeId,
      scopeTarget: eff.target,
      readOnly,
    };
  }
  if (eff.scope === "read" && !readOnly) {
    const bareUpper = rawMcpOperationName(toolName, tool).toUpperCase();
    const isComposioTool =
      family === "composio" ||
      tool?.sourceMeta?.kind === "composio" ||
      tool?.sourceMeta?.isComposio === true ||
      String(toolName ?? "").startsWith("composio__");
    // Allow COMPOSIO_MULTI_EXECUTE_TOOL outer wrapper under `read` scope only because mcp-apps.mjs
    // enforces fail-closed inner-slug verification on every batch item before execution.
    if (allowMultiExecuteOuter && bareUpper === "COMPOSIO_MULTI_EXECUTE_TOOL" && isComposioTool) {
      return {
        setting: baseline,
        allowed: true,
        requiresInnerScopeCheck: true,
        reason: null,
        scope: eff.scope,
        scopeSource: eff.source,
        scopeId: eff.scopeId,
        scopeTarget: eff.target,
        readOnly: false,
      };
    }
    const kindLabel = eff.source === "routine" ? "routine" : "Space";
    return {
      setting: "off",
      allowed: false,
      reason: `Tool "${toolName}" requires Write access, but this ${kindLabel}'s connector scope is set to Read only (${eff.target}).`,
      scope: eff.scope,
      scopeSource: eff.source,
      scopeId: eff.scopeId,
      scopeTarget: eff.target,
      readOnly,
    };
  }
  return {
    setting: baseline,
    allowed: true,
    reason: null,
    scope: eff.scope,
    scopeSource: eff.source,
    scopeId: eff.scopeId,
    scopeTarget: eff.target,
    readOnly,
  };
}

/**
 * Evaluate every inner tool slug of a `COMPOSIO_MULTI_EXECUTE_TOOL` batch against routine/Space scopes
 * and Background Sync rules before execution. Fail-closed: unknown/unannotated inner slugs are treated as write.
 * Returns `{ allowed: boolean, blocked: Array<{ slug, target, reason }> }`.
 */
export function evaluateComposioMultiExecuteScopes(
  context,
  bot,
  chat,
  run,
  task,
  args,
  { innerToolLookup = null, serverFamily = null } = {},
) {
  const hasToolsArray = Array.isArray(args?.tools);
  const items = hasToolsArray ? args.tools : [];
  const blocked = [];
  const outerTargets = ["composio", "mcp", ...(serverFamily ? [serverFamily] : [])];
  const outerScope = resolveEffectiveConnectorScope(context, chat, run, outerTargets).scope;
  if (!hasToolsArray || items.length === 0) {
    // Fail closed when any narrowing Composio or parent MCP scope (`off`/`read`) is active.
    if (outerScope === "off" || outerScope === "read" || hasNarrowingComposioScope(context, chat, run)) {
      blocked.push({
        slug: "(empty)",
        target: "composio",
        reason: "COMPOSIO_MULTI_EXECUTE_TOOL requires a non-empty tools array when a Composio or MCP connector scope is active.",
      });
    }
    return { allowed: blocked.length === 0, blocked };
  }
  for (const item of items) {
    const slug = String(item?.tool_slug ?? item?.toolSlug ?? item?.slug ?? item?.name ?? "").trim();
    if (!slug) {
      blocked.push({ slug: "(missing)", target: "composio", reason: "Missing inner tool_slug in COMPOSIO_MULTI_EXECUTE_TOOL batch." });
      continue;
    }
    const bareUpper = rawMcpOperationName(slug).toUpperCase();
    if (bareUpper === "COMPOSIO_MULTI_EXECUTE_TOOL") {
      blocked.push({
        slug,
        target: "composio",
        reason: "Nested COMPOSIO_MULTI_EXECUTE_TOOL calls are not allowed.",
      });
      continue;
    }
    const rawOp = rawMcpOperationName(slug);
    const proxyName = `composio__${rawOp}`;
    const toolkit = composioToolkitFromSlug(rawOp);
    const meta = typeof innerToolLookup === "function" ? innerToolLookup(rawOp) : null;
    const toolObj = {
      name: proxyName,
      family: "composio",
      sourceMeta: {
        kind: "composio",
        isComposio: true,
        operation: rawOp,
        ...(serverFamily ? { serverFamily } : {}),
      },
      ...(meta?.annotations && { annotations: meta.annotations }),
    };
    const decision = evaluateToolScopeDecision(context, bot, chat, run, task, proxyName, {
      tool: toolObj,
      allowMultiExecuteOuter: false,
    });
    if (!decision.allowed) {
      blocked.push({ slug, target: toolkit ? `composio:${toolkit}` : "composio", reason: decision.reason });
    }
  }
  return { allowed: blocked.length === 0, blocked };
}

/**
 * Single enforcement decision function for a bot + turn + tool.
 *
 * Returns `"always" | "deferred" | "off" | "denied"`:
 * - `"denied"`: forbidden by turn kind, member role (`turnAccess`), channel profile, or Background Sync,
 *               even if the bot's policy is `"always"`.
 * - `"off"`:    disabled for this bot or narrowed off/read-only by a routine or Space connector scope.
 * - `"deferred"`: allowed on demand.
 * - `"always"`: always included in the turn's tool list.
 */
export function policyFor(context, bot, chat, run, task, toolName, { tool = null, listing } = {}) {
  return evaluateToolScopeDecision(context, bot, chat, run, task, toolName, { tool, listing }).setting;
}

/** Clip a tool description to one short human-readable summary line for `tool_catalog.short_description`. */
export function shortDescription(description, maxLen = 160) {
  const text = String(description ?? "").replace(/\s+/g, " ").trim();
  if (!text) return "";
  const first = text.match(/^(.+?[.!?])(?:\s|$)/)?.[1];
  const candidate = first && first.length <= maxLen ? first : text;
  return candidate.length <= maxLen ? candidate : candidate.slice(0, maxLen - 1).trimEnd() + "…";
}

/** Build a `tool_catalog` row from a live tool definition object. */
export function buildCatalogEntry(tool, now = Date.now()) {
  const name = String(tool?.name ?? "").trim();
  const family = familyForTool(name, tool);
  const shortDesc = typeof tool?.shortDescription === "string" && tool.shortDescription.trim()
    ? shortDescription(tool.shortDescription)
    : shortDescription(typeof tool?.description === "string" ? tool.description : "");
  const description = typeof tool?.fullDescription === "string" && tool.fullDescription.trim()
    ? tool.fullDescription
    : (typeof tool?.description === "string" ? tool.description : "");
  const parameters = tool?.fullParameters && typeof tool.fullParameters === "object"
    ? tool.fullParameters
    : (tool?.parameters && typeof tool.parameters === "object"
      ? tool.parameters
      : { type: "object", properties: {} });
  const inputExamples = Array.isArray(tool?.inputExamples) && tool.inputExamples.length ? tool.inputExamples : undefined;
  const readOnly =
    tool?.annotations && typeof tool.annotations === "object"
      ? tool.annotations.readOnlyHint === true && tool.annotations.destructiveHint !== true
      : typeof tool?.sourceMeta?.readOnly === "boolean"
        ? tool.sourceMeta.readOnly
        : typeof tool?.readOnly === "boolean"
          ? tool.readOnly
          : undefined;
  const fullDefinition = {
    name,
    family,
    description,
    parameters,
    ...(readOnly !== undefined && { readOnly }),
    ...(tool?.annotations && typeof tool.annotations === "object" && { annotations: tool.annotations }),
    ...(inputExamples && { input_examples: inputExamples }),
  };
  const full_definition_json = JSON.stringify(fullDefinition);
  const hash = createHash("sha256").update(full_definition_json).digest("hex");
  return {
    name,
    family,
    short_description: shortDesc,
    full_definition_json,
    hash,
    updated_at: now,
  };
}

/** Build the grouped family + tool summary returned to desktop UI, mobile UI, and CLI. */
export function summarizeBotTools(bot, catalogEntries, policy, usageByTool = {}, hostPolicy = null, mcpServers = []) {
  const normalized = normalizeBotPolicy(policy);
  const normalizedHost = normalizeHostPolicy(hostPolicy);
  const byFamily = new Map();
  for (const fam of TOOL_FAMILIES) {
    byFamily.set(fam.id, []);
  }
  const serverMetaByFamily = new Map();
  const seen = new Set();

  const addTool = (entry, fallbackFamily = null) => {
    if (!entry?.name || seen.has(entry.name)) return;
    seen.add(entry.name);
    const fam =
      (FAMILY_BY_ID.has(entry.family) || isMcpServerFamily(entry.family))
        ? entry.family
        : (fallbackFamily ?? familyForTool(entry.name, entry));
    if (!byFamily.has(fam)) byFamily.set(fam, []);
    const { setting, source, auto, reason } = resolveBotToolSetting(normalized, entry.name, fam, normalizedHost);
    const usage = usageByTool?.[entry.name];
    let description = entry.short_description ?? entry.shortDescription ?? "";
    if (!description && typeof entry.description === "string") {
      description = shortDescription(entry.description);
    }
    if (!description && entry.full_definition_json) {
      try {
        description = shortDescription(JSON.parse(entry.full_definition_json).description);
      } catch {
        description = "";
      }
    }
    byFamily.get(fam).push({
      name: entry.name,
      family: fam,
      description,
      shortDescription: description,
      defaultSetting: defaultSettingForTool(entry.name, fam),
      setting,
      source,
      auto,
      autoReason: reason,
      usageCount: Number(usage?.count ?? 0),
      lastUsed: Number(usage?.last_used ?? usage?.lastUsed ?? 0),
    });
  };

  for (const entry of catalogEntries ?? []) addTool(entry);

  for (const server of Array.isArray(mcpServers) ? mcpServers : []) {
    const name = typeof server === "string" ? server.trim() : String(server?.name ?? "").trim();
    if (!name) continue;
    const fam = mcpServerFamilyId(name);
    if (fam === "composio") continue;
    if (!byFamily.has(fam)) byFamily.set(fam, []);
    if (!serverMetaByFamily.has(fam)) {
      serverMetaByFamily.set(fam, {
        id: fam,
        label: name,
        description: `Tools from the ${name} MCP server.`,
        mcpServer: name,
      });
    }
    for (const tool of Array.isArray(server?.tools) ? server.tools : []) {
      addTool({ ...tool, family: fam }, fam);
    }
  }

  // Also preserve explicit bot/host per-server MCP policy entries even if the server is temporarily offline.
  for (const id of [...Object.keys(normalized.families), ...Object.keys(normalizedHost.families)]) {
    if (!isMcpServerFamily(id)) continue;
    if (!byFamily.has(id)) byFamily.set(id, []);
    if (!serverMetaByFamily.has(id)) {
      const slug = mcpServerSlugFromFamily(id) ?? id;
      serverMetaByFamily.set(id, {
        id,
        label: slug,
        description: `Tools from the ${slug} MCP server.`,
        mcpServer: slug,
      });
    }
  }

  const hasMcpServers = serverMetaByFamily.size > 0;
  const families = [];
  const totals = { total: 0, always: 0, deferred: 0, off: 0 };

  const dynamicIds = [...byFamily.keys()]
    .filter((id) => !FAMILY_BY_ID.has(id))
    .sort((a, b) => (serverMetaByFamily.get(a)?.label ?? a).localeCompare(serverMetaByFamily.get(b)?.label ?? b));
  const orderedIds = [...TOOL_FAMILIES.map((f) => f.id), ...dynamicIds];
  for (const id of orderedIds) {
    const tools = (byFamily.get(id) ?? []).sort((a, b) => a.name.localeCompare(b.name));
    const isServerFam = serverMetaByFamily.has(id);
    const showEmptyUmbrella =
      id === "mcp" &&
      (hasMcpServers || Boolean(normalized.families.mcp) || Boolean(normalizedHost.families.mcp));
    if (!tools.length && !isServerFam && !showEmptyUmbrella) continue;
    const meta = FAMILY_BY_ID.get(id) ?? serverMetaByFamily.get(id) ?? { id, label: id, description: "" };
    const counts = { total: tools.length, always: 0, deferred: 0, off: 0 };
    for (const tool of tools) {
      counts[tool.setting]++;
      totals[tool.setting]++;
      totals.total++;
    }
    const explicitSetting = normalized.families[id] ?? null;
    const hostEntry = normalizedHost.families[id] ?? null;
    const hostSetting = hostEntry?.setting ?? null;
    const hostAuto = hostEntry?.auto === true;
    const hostAutoReason = hostAuto ? (hostEntry?.reason ?? null) : null;
    const autoEnabledByLink =
      id === "payments" &&
      explicitSetting === null &&
      hostAuto &&
      hostAutoReason === LINK_WALLET_AUTO_REASON &&
      tools.some((t) => t.source === "host" && t.auto && t.autoReason === LINK_WALLET_AUTO_REASON);
    let setting = "mixed";
    if (!tools.length) {
      setting = resolveBotToolSetting(normalized, "", id, normalizedHost).setting;
    } else if (counts.always === counts.total) {
      setting = "always";
    } else if (counts.deferred === counts.total) {
      setting = "deferred";
    } else if (counts.off === counts.total) {
      setting = "off";
    }
    families.push({
      id: meta.id,
      label: meta.label,
      description: meta.description,
      ...(meta.mcpServer ? { mcpServer: meta.mcpServer } : {}),
      setting,
      explicitSetting,
      hostSetting,
      hostAuto,
      hostAutoReason,
      autoEnabledByLink,
      counts,
      tools,
    });
  }

  return {
    botId: bot.id,
    botName: bot.name,
    families,
    totals,
    counts: totals,
  };
}
