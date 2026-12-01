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
import { turnAccess } from "./team-turn.mjs";

export const TOOL_POLICY_CAPABILITY = "tool-policy-v1";
export const TOOL_POLICY_SETTINGS = ["always", "deferred", "off"];
const SETTING_SET = new Set(TOOL_POLICY_SETTINGS);

/**
 * Canonical tool families in display order.
 * `aliases` allows CLI and callers to reference families using familiar short names (e.g. `today`, `vault`).
 */
export const TOOL_FAMILIES = [
  { id: "memory", label: "Memory", description: "Remember, read, and forget durable facts." },
  { id: "profile", label: "Profile", description: "Read and edit the bot's profile files." },
  { id: "wiki", label: "Wiki", description: "Search, read, and update shared wiki pages." },
  { id: "notes", label: "Working notes", description: "Leave and resolve notes on tasks and projects." },
  { id: "sessions", label: "Past chats", description: "Search and read earlier conversations.", aliases: ["sessionSearch", "session_search", "pastChats"] },
  { id: "help", label: "Botkins help", description: "Look up how Botkins works in the live FAQ.", aliases: ["howTo", "how_to_botkins", "faq"] },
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
  { id: "routines", label: "Routines", description: "Create, update, pause, and delete scheduled routines." },
  { id: "workflows", label: "Workflows", description: "Build and run event-based workflow graphs." },
  { id: "phone", label: "Phone", description: "Calendar, contacts, health, location, photos, music, and mail on a paired phone." },
  { id: "mac", label: "Mac", description: "iMessage and Mail on a Mac host." },
  { id: "browser", label: "Browser", description: "Control paired Chromium extensions or the built-in browser." },
  { id: "computerUse", label: "Computer use", description: "Inspect and interact with native desktop apps.", aliases: ["computer_use"] },
  { id: "simulators", label: "Device simulators", description: "List, open, view, and interact with iOS Simulators and Android Emulators.", aliases: ["simulator", "devices"] },
  { id: "composio", label: "Connected apps", description: "Connect and call Composio and MCP app tools.", aliases: ["connects", "mcp"] },
  { id: "secureInputs", label: "Vault & passwords", description: "Saved credentials and secure input prompts.", aliases: ["vault", "secure_inputs"] },
  { id: "payments", label: "Agent payments", description: "Stripe Link wallet spend requests and checkout fill.", aliases: ["link_payments", "linkWallet"] },
  { id: "plugins", label: "Plugins", description: "Search and propose Botkins plugins." },
  { id: "mcp", label: "MCP apps", description: "Tools provided by connected MCP servers." },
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

/** Automatic host-level default reason recorded when connecting Stripe Link turns payments on demand. */
export const LINK_WALLET_AUTO_REASON = "link-wallet";

export const DEFAULT_ALWAYS_TOOLS = new Set([
  "memory_read",
  "memory_save",
  "memory_forget",
  "wiki_search",
  "wiki_read",
  "note_list",
  "note_add",
  "note_resolve",
  "session_search",
  "how_to_botkins",
  "ask_user",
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
  // profile
  ["profile_read", "profile"],
  ["profile_write", "profile"],
  // wiki
  ["wiki_search", "wiki"],
  ["wiki_read", "wiki"],
  ["wiki_write", "wiki"],
  ["wiki_edit", "wiki"],
  ["wiki_organize", "wiki"],
  // notes
  ["note_list", "notes"],
  ["note_add", "notes"],
  ["note_resolve", "notes"],
  // sessions
  ["session_search", "sessions"],
  ["session_read", "sessions"],
  // help
  ["how_to_botkins", "help"],
  ["ask_user", "help"],
  // reactions
  ["react", "reactions"],
  ["emote", "reactions"],
  // projects
  ["project_info", "projects"],
  ["todo_list", "projects"],
  ["todo_add", "projects"],
  ["todo_update", "projects"],
  ["update_plan", "projects"],
  // tasks
  ["task_create", "tasks"],
  ["task_list", "tasks"],
  ["task_update", "tasks"],
  // teamwork
  ["ask_teammate", "teamwork"],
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
  // panels
  ["today_list", "panels"],
  ["space_list", "panels"],
  ["today_publish", "panels"],
  ["render_card", "panels"],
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
  ["board_update", "board"],
  // apps
  ["show_app", "apps"],
  ["update_app", "apps"],
  // claudeArtifacts
  ["claude_artifact", "claudeArtifacts"],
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
  ["workflow_pause", "workflows"],
  ["workflow_resume", "workflows"],
  ["workflow_delete", "workflows"],
  // computerUse
  ["computer_apps", "computerUse"],
  ["computer_observe", "computerUse"],
  ["computer_act", "computerUse"],
  ["computer_desktop", "computerUse"],
  // simulators
  ["simulator_list", "simulators"],
  ["simulator_open", "simulators"],
  ["simulator_screenshot", "simulators"],
  ["simulator_input", "simulators"],
  ["simulator_close", "simulators"],
  // composio
  ["request_app_connection", "composio"],
  // secureInputs
  ["request_secure_input", "secureInputs"],
  ["use_secure_input", "secureInputs"],
  ["browser_form", "secureInputs"],
  ["find_saved_credentials", "secureInputs"],
  ["use_credential", "secureInputs"],
  // payments
  ["payment_request", "payments"],
  ["payment_status", "payments"],
  ["payment_cancel", "payments"],
  ["payment_fill", "payments"],
  // plugins
  ["search_plugins", "plugins"],
  ["propose_plugin", "plugins"],
  // scriptCommands
  ["script_command_list", "scriptCommands"],
  ["script_command_create", "scriptCommands"],
  // updates
  ["check_app_update", "updates"],
  ["install_app_update", "updates"],
]);

/** Tools that belong to the helper-chat records group (subject to read-only cuts below). */
const HELPER_RECORD_FAMILIES = new Set(["projects", "memory", "profile", "wiki", "notes", "sessions", "help"]);

/** Tools omitted in unattended runs (helper, panel refresh, routine, task, workflow). */
const UNATTENDED_DENIED_TOOLS = new Set([
  "memory_save",
  "memory_forget",
  "profile_write",
  "wiki_write",
  "wiki_edit",
  "wiki_organize",
  "ask_user",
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
const UNATTENDED_DENIED_FAMILIES = new Set(["plugins", "scriptCommands", "secureInputs", "payments"]);

/** Families omitted in helper, panel refresh, routine, or task runs (allowed in interactive workflow agent turns only if module allows). */
const NON_INTERACTIVE_DENIED_FAMILIES = new Set(["updates", "sidepane", "reactions", "payments"]);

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
  "plugins",
  "notes",
  "browser",
]);

const PANEL_REFRESH_DENIED_TOOLS = new Set(["render_card", "today_routine", "today_remove", "ask_user"]);

/** Tools restricted to the host owner (denied in member turns). */
const OWNER_ONLY_FAMILIES = new Set(["notes", "scriptCommands", "browser", "computerUse", "claudeArtifacts", "payments"]);
const OWNER_ONLY_TOOLS = new Set([
  "find_saved_credentials",
  "use_credential",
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
  "node_screen_info",
  "node_screen_capture",
  "node_screen_input",
  "node_notify",
]);

/** Resolve a canonical family ID from a name or alias, or null if unknown. */
export function normalizeFamilyId(value) {
  if (typeof value !== "string") return null;
  const trimmed = value.trim();
  if (!trimmed) return null;
  return FAMILY_LOOKUP.get(trimmed.toLowerCase()) ?? null;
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
  if (name.startsWith("note_")) return "notes";
  if (name.startsWith("todo_") || name.startsWith("project_")) return "projects";
  if (name.startsWith("composio__") || name.includes("__")) return "composio";
  return "other";
}

/** Return the shipped default setting for a tool ("off" for opt-in families, "always" for core tools, "deferred" otherwise). */
export function defaultSettingForTool(toolName, family = familyForTool(toolName)) {
  if (DEFAULT_OFF_FAMILIES.has(family)) return "off";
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
 * Precedence: per-tool override > per-family override > host family default > shipped default.
 */
export function resolveBotToolSetting(policy, toolName, family = familyForTool(toolName), hostPolicy = null) {
  const toolOverride = policy?.tools?.[toolName];
  if (SETTING_SET.has(toolOverride)) return { setting: toolOverride, source: "tool", auto: false, reason: null };
  const familyOverride = policy?.families?.[family];
  if (SETTING_SET.has(familyOverride)) return { setting: familyOverride, source: "family", auto: false, reason: null };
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
  return { setting: defaultSettingForTool(toolName, family), source: "default", auto: false, reason: null };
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
  const isRoutine = run?.scheduleId != null;
  const isTask = !!run?.taskId;
  const isWorkflow = !!run?.workflowRunId;
  const isChannel = !!chat?.channel;
  const unattended = isHelper || isPanelRefresh || isRoutine || isTask || isWorkflow;

  // Channel restrictions
  if (isChannel) {
    if (toolName === "ask_user") return true;
    const profile = context?.channels?.toolProfileForChat?.(chat) ?? "restricted";
    if (profile === "restricted" && !RESTRICTED_READ_ONLY_TOOLS.has(toolName)) return true;
  }

  // Member role restrictions (from team-turn.mjs:turnAccess)
  if (access?.member) {
    if (OWNER_ONLY_FAMILIES.has(family) || OWNER_ONLY_TOOLS.has(toolName)) return true;
    if (family === "plugins" && !access.plugins) return true;
    if (family === "composio" && !access.mcp) return true;
  } else {
    if (family === "plugins" && access?.plugins === false) return true;
    if (family === "composio" && access?.mcp === false) return true;
  }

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
    // ONLY use_credential, find_saved_credentials, and browser_form (never request_secure_input,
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
      (toolName === "use_credential" || toolName === "find_saved_credentials" || toolName === "browser_form");
    if (!allowWorkflowCredentialTool) {
      if (UNATTENDED_DENIED_TOOLS.has(toolName)) return true;
      if (UNATTENDED_DENIED_FAMILIES.has(family)) return true;
    }
  }

  // Helper, panel, routine, or task turns (non-interactive)
  if (isHelper || isPanelRefresh || isRoutine || isTask) {
    if (NON_INTERACTIVE_DENIED_FAMILIES.has(family)) return true;
  }

  // Routines and tasks cannot create new routines (prevents self-multiplying schedules)
  if ((isRoutine || isTask) && toolName === "routine_create") return true;

  // Reaction turns and proactive checks cannot use script commands
  if ((run?.reaction || run?.recovery?.proactiveCheck) && family === "scriptCommands") return true;

  // Agent payments are strictly restricted to interactive, private owner chats.
  // Deny in reaction/proactive/proactiveCheck turns, all channel chats (including standard profile),
  // subagent chats, temporary chats, and shared/multi-person chats (fail-closed).
  if (family === "payments") {
    if (run?.reaction || run?.proactive || run?.recovery?.proactiveCheck) return true;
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

/**
 * Single enforcement decision function for a bot + turn + tool.
 *
 * Returns `"always" | "deferred" | "off" | "denied"`:
 * - `"denied"`: forbidden by turn kind, member role (`turnAccess`), or channel profile, even if
 *               the bot's policy is `"always"`.
 * - `"off"`:    disabled for this bot by per-tool or per-family setting.
 * - `"deferred"`: allowed on demand (treated like `"always"` in PR 1 `sessionTools`).
 * - `"always"`: always included in the turn's tool list.
 *
 * Designed as the single place this decision is made — used by `workspace.sessionTools` in PR 1
 * and `tool_call` in PR 2.
 */
export function policyFor(context, bot, chat, run, task, toolName, { tool = null } = {}) {
  const catalogMap = context?.toolCatalogMap?.() ?? context?.catalogMap ?? null;
  const family = familyForTool(toolName, tool, catalogMap);
  if (isDeniedByTurn(context, bot, chat, run, task, toolName, family)) return "denied";
  const botId = typeof bot === "string" ? bot : bot?.id;
  const policy = botId && context?.getBotToolPolicy ? context.getBotToolPolicy(botId) : emptyBotPolicy();
  const hostPolicy = context?.getHostToolPolicy ? context.getHostToolPolicy() : null;
  return resolveBotToolSetting(policy, toolName, family, hostPolicy).setting;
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
  const fullDefinition = {
    name,
    family,
    description,
    parameters,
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
export function summarizeBotTools(bot, catalogEntries, policy, usageByTool = {}, hostPolicy = null) {
  const normalized = normalizeBotPolicy(policy);
  const normalizedHost = normalizeHostPolicy(hostPolicy);
  const byFamily = new Map();
  for (const fam of TOOL_FAMILIES) {
    byFamily.set(fam.id, []);
  }
  const seen = new Set();
  for (const entry of catalogEntries ?? []) {
    if (!entry?.name || seen.has(entry.name)) continue;
    seen.add(entry.name);
    const fam = FAMILY_BY_ID.has(entry.family) ? entry.family : familyForTool(entry.name, entry);
    if (!byFamily.has(fam)) byFamily.set(fam, []);
    const { setting, source, auto, reason } = resolveBotToolSetting(normalized, entry.name, fam, normalizedHost);
    const usage = usageByTool?.[entry.name];
    let description = entry.short_description ?? "";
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
  }

  const families = [];
  const totals = { total: 0, always: 0, deferred: 0, off: 0 };

  const orderedIds = [...TOOL_FAMILIES.map((f) => f.id), ...[...byFamily.keys()].filter((id) => !FAMILY_BY_ID.has(id))];
  for (const id of orderedIds) {
    const tools = (byFamily.get(id) ?? []).sort((a, b) => a.name.localeCompare(b.name));
    if (!tools.length) continue;
    const meta = FAMILY_BY_ID.get(id) ?? { id, label: id, description: "" };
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
    if (counts.always === counts.total) setting = "always";
    else if (counts.deferred === counts.total) setting = "deferred";
    else if (counts.off === counts.total) setting = "off";
    families.push({
      id: meta.id,
      label: meta.label,
      description: meta.description,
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
