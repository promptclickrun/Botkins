//! The one place that decides what a bot may do with a tool in a turn.
//!
//! A tool is "always" or "deferred" (there), "off" (the bot's own setting, or a routine's or Space's
//! scope, turns it off) or "denied" (the kind of turn, the person's role or the channel forbids it
//! whatever the bot's setting). Listing a turn's tools and calling one ask the same question.
//!
//! Follows desktop/desktop/tool-policy.mjs (the turn's cuts, scopes and `policyFor`) and
//! `policyFor` of workspace.mjs.

use std::sync::Arc;

use bk_base::{Json, Map, Value, js, json};
use bk_core::{
    Turn, Workspace,
    people::{Access, People, Sender, agent_origin, is_routine_chat},
};
use bk_state::{Chat, Docs, Run, State};

use crate::{
    background::{
        composio_tool_blocked_in_background, find_composio_server, is_background_turn, is_mac_source_allowed_in_background, is_mcp_server_allowed_in_background,
    },
    families::{
        Catalog, empty_bot_policy, family_for_tool, is_mcp_server_family, mcp_server_slug, mcp_server_slug_from_family, phone_source, resolve_bot_tool_setting,
    },
    scope::{is_tool_verified_read_only, raw_mcp_operation_name, scope_targets_for_tool},
    tables::{
        DISPATCH_CONTEXT_READS, EXTERNAL_AGENT_TOOLS, HELPER_RECORD_FAMILIES, INBOX_TURN_TOOLS, NON_INTERACTIVE_DENIED_FAMILIES, OWNER_ONLY_FAMILIES,
        OWNER_ONLY_TOOLS, PANEL_REFRESH_DENIED_FAMILIES, PANEL_REFRESH_DENIED_TOOLS, UNATTENDED_DENIED_FAMILIES, UNATTENDED_DENIED_TOOLS,
    },
};

/// The tools a restricted channel chat has: those that only read what the owner shares.
pub const RESTRICTED_READ_ONLY_TOOLS: [&str; 4] = ["wiki_read", "wiki_search", "session_search", "session_read"];

/// Tools a reviewer that only reads may use.
const READ_ONLY_WORKER_TOOLS: &[&str] = &[
    "memory_read",
    "memory_search",
    "memory_explain",
    "people_read",
    "people_search",
    "profile_read",
    "wiki_search",
    "wiki_read",
    "note_list",
    "session_search",
    "session_read",
    "how_to_botkins",
    "usage_report",
    "project_info",
    "todo_list",
    "task_list",
    "list_host_teammates",
    "list_node_hosts",
    "list_node_files",
    "node_read_file",
    "node_stat_file",
    "node_search_files",
    "node_which",
    "today_list",
    "space_list",
    "side_pane_list",
    "board_list",
    "feed_brief_get",
    "routine_list",
    "workflow_list",
    "workflow_get",
    "script_command_list",
    "tool_search",
    "tool_get",
    "tool_call",
    "skill_read",
    "read",
    "grep",
    "find",
    "ls",
];

/// What a turn is, beyond its chat and run: the work that asked for it and what it may do.
///
/// Read from the turn: its sender, its child id, and `turn.state().more` for `subagent`,
/// `recovering`, `unattended` and `readOnlyWorker` (true or false) and `pluginProfile` (the names of
/// the only tools a plugin's profile allows, in lowercase).
#[derive(Clone, Default)]
pub struct Task {
    pub sender: Sender,
    pub child_id: Option<String>,
    pub subagent: bool,
    pub recovering: bool,
    pub unattended: bool,
    pub read_only_worker: bool,
    pub plugin_tools: Option<Vec<String>>,
    /// The turn itself, for the checks that ask whether it is still the chat's.
    pub turn: Option<Arc<Turn>>,
}

impl Task {
    /// A call that is no turn's: the bot's own listing.
    pub fn none() -> Self {
        Self::default()
    }

    pub fn of(turn: &Arc<Turn>) -> Self {
        let state = turn.state();
        Self {
            sender: turn.sender.clone(),
            child_id: turn.child_id.clone(),
            subagent: state.more.truthy("subagent"),
            recovering: turn.recovering || state.more.truthy("recovering"),
            unattended: state.more.truthy("unattended"),
            read_only_worker: state.more.truthy("readOnlyWorker"),
            plugin_tools: state.more.at("pluginProfile").as_array().map(|tools| tools.iter().filter_map(Value::as_str).map(str::to_lowercase).collect()),
            turn: Some(turn.clone()),
        }
    }
}

/// What a decision is about: the workspace's state, the chat and the run of the turn, and the turn.
pub struct Scene<'a> {
    pub ws: &'a Workspace,
    pub state: &'a State,
    pub chat: &'a Chat,
    /// The chat as JSON, without its messages.
    pub card: Value,
    pub run: Option<&'a Run>,
    /// The run as JSON, or null.
    pub run_card: Value,
    pub task: &'a Task,
    people: People<'a>,
}

impl<'a> Scene<'a> {
    pub fn new(ws: &'a Workspace, state: &'a State, chat: &'a Chat, run: Option<&'a Run>, task: &'a Task) -> Self {
        let run_card = run.map_or(Value::Null, |run| Value::Object(bk_state::Doc::to_map(run)));
        Self { ws, state, chat, card: bk_core::people::chat_card(chat), run, run_card, task, people: ws.people(state) }
    }

    fn access(&self) -> Access {
        self.people.access(self.chat, &self.task.sender)
    }

    fn is_private_chat_of(&self, person: &str) -> bool {
        self.people.is_private_chat_of(self.chat, person)
    }

    fn turn_person(&self) -> String {
        self.people.turn_person(self.chat, &self.task.sender, self.run)
    }

    fn can_read_personal_context(&self) -> bool {
        // A channel's conversation is shared by its nature.
        if bk_core::rules::is_channel_chat(self.chat) {
            return false;
        }
        if self.people.is_owner_only(self.chat) {
            return true;
        }
        let Some(turn) = &self.task.turn else { return false };
        if !self.card.truthy("hostDispatch") || !turn.is_live() || !self.ws.active.is(turn) {
            return false;
        }
        let people = self.people.of(self.chat);
        people.created_by == bk_core::OWNER && people.invited.is_empty()
    }
}

/// What a run or a chat says of a routine: the ids a routine's scope can be saved under.
pub fn routine_ids_for_turn(card: &Value, run: &Value) -> Vec<String> {
    let mut ids: Vec<String> = Vec::new();
    let mut add = |id: &Value| {
        if id.is_null() {
            return;
        }
        let text = js::trim(&js::string(id)).to_owned();
        if !text.is_empty() && !ids.contains(&text) {
            ids.push(text);
        }
    };
    let routine_chat = card.list("schedules").iter().any(|entry| entry.at("routine") == true);
    if run.at("scheduleId").is_null() && !routine_chat {
        return Vec::new();
    }
    if card.truthy("id") {
        add(card.at("id"));
    }
    if !run.at("scheduleId").is_null() {
        add(run.at("scheduleId"));
    }
    for schedule in card.list("schedules") {
        if schedule.truthy("routine") && !schedule.at("id").is_null() {
            add(schedule.at("id"));
        }
    }
    ids
}

/// The Space that governs a turn: its chat's, or its panel's.
pub fn space_id_for_turn(state: &State, card: &Value, run: &Value) -> Option<String> {
    if let Some(id) = card.text("spaceId").map(js::trim).filter(|id| !id.is_empty()) {
        return Some(id.to_owned());
    }
    let panel = [run.at("panelId"), card.at("panelId"), card.at("aboutPanelId")].into_iter().find(|id| bk_base::json::truthy(id))?;
    let panel = state.doc(Docs::Panels, panel.as_str()?)?;
    panel.text("spaceId").map(js::trim).filter(|id| !id.is_empty()).map(str::to_owned)
}

/// The saved policies a decision reads. Always the current ones: a policy changed during a turn counts at once.
pub trait Lookup {
    /// A bot's own choices, `{ families, tools }`.
    fn bot(&self, bot: &str) -> Value;
    /// The host's, `{ families }`.
    fn host(&self) -> Value;
    /// A routine's connector scopes, `{ [target]: { scope, updatedAt } }`.
    fn routine_scope(&self, routine: &str) -> Value;
    /// A Space's.
    fn space_scope(&self, space: &str) -> Value;
}

/// One routine's or Space's scope, as a listing keeps it.
#[derive(Clone, Debug, PartialEq)]
pub struct ScopeSet {
    /// "routine" or "space".
    pub source: &'static str,
    pub scope_id: String,
    pub map: Value,
}

/// The policies as they were when a tool list was made, for that one listing.
#[derive(Clone, Debug, PartialEq)]
pub struct Listing {
    pub bot: Value,
    pub host: Value,
    pub scopes: Vec<ScopeSet>,
}

/// The connector scopes that govern a turn.
pub fn connector_scopes(scene: &Scene, lookup: &dyn Lookup) -> Vec<ScopeSet> {
    let mut scopes: Vec<ScopeSet> = routine_ids_for_turn(&scene.card, &scene.run_card)
        .into_iter()
        .map(|id| ScopeSet { source: "routine", map: lookup.routine_scope(&id), scope_id: id })
        .collect();
    if let Some(id) = space_id_for_turn(scene.state, &scene.card, &scene.run_card) {
        scopes.push(ScopeSet { source: "space", map: lookup.space_scope(&id), scope_id: id });
    }
    scopes
}

/// The policies for one listing of a turn's tools.
pub fn listing_policies(scene: &Scene, lookup: &dyn Lookup, bot: &str) -> Listing {
    Listing { bot: lookup.bot(bot), host: lookup.host(), scopes: connector_scopes(scene, lookup) }
}

fn unattended_turn(scene: &Scene) -> bool {
    let (card, run) = (&scene.card, &scene.run_card);
    card.truthy("helper")
        || run.truthy("panelId")
        || is_routine_run(run)
        || run.truthy("taskId")
        || run.truthy("workflowRunId")
        || run.at("inbox").truthy("unattended")
}

fn is_routine_run(run: &Value) -> bool {
    !run.at("scheduleId").is_null() || run.truthy("proactive") || run.at("recovery").truthy("proactiveCheck")
}

/// Whether the kind of turn, the person's role or the channel forbids a tool whatever the bot's setting.
pub fn is_denied_by_turn(scene: &Scene, tool_name: &str, family: &str) -> bool {
    let (card, run, task) = (&scene.card, &scene.run_card, scene.task);
    let access = scene.access();
    let is_helper = card.truthy("helper");
    let is_subagent = card.truthy("subagent");
    let is_panel_refresh = run.truthy("panelId");
    let is_routine = is_routine_run(run);
    let is_task = run.truthy("taskId");
    let is_workflow = run.truthy("workflowRunId");
    let is_channel = card.truthy("channel");
    let routine_chat = is_routine_chat(scene.chat);
    let private = || scene.is_private_chat_of(&scene.turn_person());

    // A peer receives text, not the temporary turn's cards, apps or Studio tabs.
    if card.truthy("hostDispatch") && (family == "sidepane" || matches!(tool_name, "show_app" | "render_ui" | "render_card")) {
        return true;
    }
    let unattended = unattended_turn(scene);

    // The phone's Home and alarms never run for a turn nobody watches; a read does not authorize that.
    if phone_source(tool_name) == Some("homekit")
        && (unattended
            || is_subagent
            || task.subagent
            || task.recovering
            || task.unattended
            || task.read_only_worker
            || run.truthy("upkeep")
            || run.truthy("reaction")
            || run.truthy("widgetId")
            || run.truthy("routineId")
            || run.truthy("workflowId")
            || routine_chat
            || !private())
    {
        return true;
    }
    if phone_source(tool_name) == Some("alarms")
        && (unattended || run.truthy("upkeep") || run.truthy("reaction") || task.subagent || routine_chat || !private())
    {
        return true;
    }

    // A verified dispatch of the same owner may read the destination bot's personal context.
    if matches!(family, "memory" | "profile" | "people") && tool_name != "resolve_location" {
        if !scene.can_read_personal_context() {
            return true;
        }
        if card.truthy("hostDispatch") && !DISPATCH_CONTEXT_READS.contains(&tool_name) {
            return true;
        }
    }

    if is_channel {
        if matches!(tool_name, "ask_user" | "ask_person") {
            return true;
        }
        if scene.ws.channels().tool_profile(scene.chat) == "restricted" && !RESTRICTED_READ_ONLY_TOOLS.contains(&tool_name) {
            return true;
        }
    }

    let is_mcp_family = family == "composio" || family == "mcp" || is_mcp_server_family(family);
    if access.member {
        if !scene.people.tool_allowed(scene.chat, &task.sender, tool_name, family) {
            return true;
        }
        if (OWNER_ONLY_FAMILIES.contains(&family) && tool_name != "resolve_location") || OWNER_ONLY_TOOLS.contains(&tool_name) {
            return true;
        }
        if family == "plugins" && !access.plugins {
            return true;
        }
        if is_mcp_family && !access.mcp {
            return true;
        }
    } else {
        if family == "plugins" && !access.plugins {
            return true;
        }
        if is_mcp_family && !access.mcp {
            return true;
        }
    }

    let inbox = run.truthy("inbox");
    if (inbox || access.agent || task.sender.agent().is_some() || agent_origin(run).is_some())
        && (is_mcp_family || family == "plugins" || !(if inbox { INBOX_TURN_TOOLS } else { EXTERNAL_AGENT_TOOLS }).contains(&tool_name))
    {
        return true;
    }

    if is_helper && (!HELPER_RECORD_FAMILIES.contains(&family) || family == "notes") {
        return true;
    }
    if is_subagent && family == "subagents" {
        return true;
    }

    if is_panel_refresh {
        if PANEL_REFRESH_DENIED_FAMILIES.contains(&family) || PANEL_REFRESH_DENIED_TOOLS.contains(&tool_name) {
            return true;
        }
        if family == "workflows" && !(tool_name == "workflow_answer" && run.truthy("workflowRunId") && run.truthy("workflowNodeId")) {
            return true;
        }
    }

    if unattended {
        // An owner's workflow step with credentials attached may use only these two.
        let allow_credential_tool = is_workflow
            && !is_helper
            && !is_panel_refresh
            && !is_routine
            && !is_task
            && !run.list("workflowCredentials").is_empty()
            && matches!(tool_name, "use_credential" | "find_saved_credentials");
        // A live, authorized local delegate has a person in its parent
        // chat. Only its question card can cross this unattended boundary.
        let delegated_question = is_helper
            && tool_name == "ask_person"
            && family == "help"
            && !is_panel_refresh
            && !is_task
            && !is_workflow
            && !is_routine
            && !inbox
            && task.turn.as_ref().is_some_and(|turn| matches!(scene.ws.teammates().request_worker(scene.ws, scene.state, turn), Ok(Some(_))));
        if !allow_credential_tool && !delegated_question && (UNATTENDED_DENIED_TOOLS.contains(&tool_name) || UNATTENDED_DENIED_FAMILIES.contains(&family)) {
            return true;
        }
    }

    if (is_helper || is_panel_refresh || is_routine || is_task) && NON_INTERACTIVE_DENIED_FAMILIES.contains(&family) {
        return true;
    }
    // A routine never asks the person to open their phone.
    if (is_routine || routine_chat) && family == "phone" {
        return true;
    }
    // A routine or a task can't make a routine, which would make schedules multiply.
    if (is_routine || is_task) && tool_name == "routine_create" {
        return true;
    }
    if run.truthy("reaction") && family == "scriptCommands" {
        return true;
    }
    if matches!(tool_name, "resolve_location" | "phone_location") && !private() {
        return true;
    }
    if tool_name == "phone_location" && (is_routine || is_panel_refresh || is_task || is_workflow || is_helper || routine_chat) {
        return true;
    }

    // Payments are for an attended, private chat of the owner, and nothing else.
    if family == "payments" || family == "merchant" {
        if card.truthy("hostDispatch") || run.truthy("routineId") || run.truthy("workflowId") || task.subagent {
            return true;
        }
        if run.truthy("reaction") || is_routine {
            return true;
        }
        if is_channel || is_subagent || card.truthy("temporary") {
            return true;
        }
        if !scene.people.chat(&scene.chat.id).invited.is_empty() {
            return true;
        }
    }
    false
}

/// Whether Background Sync forbids a tool in a background turn. Scopes never undo this.
pub fn is_denied_by_background_sync(scene: &Scene, tool_name: &str, family: &str, tool: Option<&Value>) -> bool {
    let background = is_background_turn(&scene.run_card);
    // The Mac adapter also treats helpers and task/workflow turns as unattended.
    if !background && !(scene.card.truthy("helper") || scene.run_card.truthy("taskId") || scene.run_card.truthy("workflowRunId")) {
        return false;
    }
    let settings = scene.state.settings();
    let name = js::trim(tool_name);
    let connector = tool.and_then(|tool| tool.at("sourceMeta").text("connector")).map(|text| js::trim(text).to_lowercase());
    if connector.as_deref() == Some("mac_imessage") || name.starts_with("imessage_") {
        return !is_mac_source_allowed_in_background(settings, "imessage");
    }
    if connector.as_deref() == Some("mac_mail") || name.starts_with("mail_") {
        return !is_mac_source_allowed_in_background(settings, "mail");
    }
    if !background {
        return false;
    }
    let servers = scene.state.key("mcpServers").as_array().map_or(&[][..], Vec::as_slice);
    if family == "composio" || name.starts_with("composio__") {
        if find_composio_server(servers).is_some_and(|composio| !is_mcp_server_allowed_in_background(composio)) {
            return true;
        }
        if !composio_tool_blocked_in_background(settings, name).is_empty() {
            return true;
        }
    }
    if is_mcp_server_family(family) {
        let slug = mcp_server_slug_from_family(family);
        let server = servers.iter().find(|server| server.text("name").is_some_and(|name| !name.is_empty() && Some(mcp_server_slug(name)) == slug));
        if server.is_some_and(|server| !is_mcp_server_allowed_in_background(server)) {
            return true;
        }
    }
    false
}

/// What the strictest routine or Space scope says of a tool's targets.
#[derive(Clone, Debug, PartialEq)]
pub struct Effective {
    /// "inherit", "off", "read" or "write".
    pub scope: &'static str,
    pub source: Option<&'static str>,
    pub scope_id: Option<String>,
    pub target: Option<String>,
}

fn rank(level: &str) -> u8 {
    match level {
        "off" => 0,
        "read" => 1,
        "write" => 2,
        _ => 3,
    }
}

/// The strictest scope among the routine's and the Space's, for the targets given.
pub fn resolve_effective_connector_scope(targets: &[String], scopes: &[ScopeSet]) -> Effective {
    let mut best = Effective { scope: "inherit", source: None, scope_id: None, target: None };
    for set in scopes {
        let Some(map) = set.map.as_object() else { continue };
        for target in targets {
            let entry = map.at(target);
            let level = if entry.is_string() { entry } else { entry.at("scope") };
            let Some(level) = ["off", "read", "write"].into_iter().find(|stored| level == *stored) else { continue };
            if rank(level) < rank(best.scope) {
                best = Effective { scope: level, source: Some(set.source), scope_id: Some(set.scope_id.clone()), target: Some(target.clone()) };
            }
        }
    }
    best
}

/// Whether a routine's or a Space's scope narrows Composio in any way ("off" or "read" on it or on a toolkit).
pub fn has_narrowing_composio_scope(scopes: &[ScopeSet]) -> bool {
    scopes.iter().any(|set| {
        set.map.as_object().is_some_and(|map| {
            map.iter().any(|(target, entry)| {
                if target != "composio" && !target.starts_with("composio:") {
                    return false;
                }
                let level = if entry.is_string() { entry } else { entry.at("scope") };
                level == "off" || level == "read"
            })
        })
    })
}

/// The decision about one tool in one turn.
#[derive(Clone, Debug, PartialEq)]
pub struct Decision {
    /// "always", "deferred", "off" or "denied".
    pub setting: &'static str,
    pub allowed: bool,
    pub reason: Option<String>,
    pub requires_inner_scope_check: bool,
    pub scope: &'static str,
    pub scope_source: Option<&'static str>,
    pub scope_id: Option<String>,
    pub scope_target: Option<String>,
    pub read_only: bool,
}

impl Decision {
    /// The decision as the JavaScript host writes it.
    pub fn to_json(&self) -> Value {
        let mut out = Map::new();
        out.insert("setting".into(), self.setting.into());
        out.insert("allowed".into(), self.allowed.into());
        if self.requires_inner_scope_check {
            out.insert("requiresInnerScopeCheck".into(), true.into());
        }
        out.insert("reason".into(), self.reason.clone().into());
        out.insert("scope".into(), self.scope.into());
        out.insert("scopeSource".into(), self.scope_source.into());
        out.insert("scopeId".into(), self.scope_id.clone().into());
        out.insert("scopeTarget".into(), self.scope_target.clone().into());
        out.insert("readOnly".into(), self.read_only.into());
        Value::Object(out)
    }
}

fn refused(setting: &'static str, reason: String, read_only: bool) -> Decision {
    Decision {
        setting,
        allowed: false,
        reason: Some(reason),
        requires_inner_scope_check: false,
        scope: "inherit",
        scope_source: None,
        scope_id: None,
        scope_target: None,
        read_only,
    }
}

/// What `evaluate` is given besides the scene.
pub struct Ask<'a> {
    /// The bot whose own settings count.
    pub bot: &'a str,
    pub tool_name: &'a str,
    /// The tool, as a JSON view of it (see [`crate::view`]), when the caller has it.
    pub tool: Option<&'a Value>,
    pub catalog: Option<&'a Catalog>,
    /// Whether the batch dispatcher of Composio passes under "read": each inner call is checked when it runs.
    pub allow_multi_execute_outer: bool,
    pub listing: Option<&'a Listing>,
}

/// The whole decision: the turn's cuts, Background Sync, the bot's setting and the scopes.
pub fn evaluate(scene: &Scene, lookup: &dyn Lookup, ask: &Ask) -> Decision {
    let Ask { bot, tool_name, tool, catalog, allow_multi_execute_outer, listing } = *ask;
    let family = family_for_tool(Some(tool_name), tool, catalog);
    let read_only = || is_tool_verified_read_only(Some(tool_name), tool, catalog);
    if is_denied_by_turn(scene, tool_name, &family) {
        return refused("denied", format!("Tool \"{tool_name}\" is not allowed in this turn."), read_only());
    }
    if is_denied_by_background_sync(scene, tool_name, &family, tool) {
        return refused("denied", format!("Tool \"{tool_name}\" is blocked by Background Sync policy."), read_only());
    }
    let own;
    let (policy, host) = match listing {
        Some(listing) => (&listing.bot, &listing.host),
        None => {
            own = (if bot.is_empty() { empty_bot_policy() } else { lookup.bot(bot) }, lookup.host());
            (&own.0, &own.1)
        }
    };
    let baseline = resolve_bot_tool_setting(policy, tool_name, &family, Some(host)).setting;
    let read_only = read_only();
    if baseline == "off" {
        return refused("off", format!("Tool \"{tool_name}\" is turned off for this bot."), read_only);
    }
    let targets = scope_targets_for_tool(Some(tool_name), tool, catalog);
    let scopes_own;
    let scopes = match listing {
        Some(listing) => &listing.scopes,
        None => {
            scopes_own = connector_scopes(scene, lookup);
            &scopes_own
        }
    };
    let eff = resolve_effective_connector_scope(&targets, scopes);
    let kind = if eff.source == Some("routine") { "routine" } else { "Space" };
    let with_scope = |setting: &'static str, allowed: bool, reason: Option<String>, inner: bool, read_only: bool| Decision {
        setting,
        allowed,
        reason,
        requires_inner_scope_check: inner,
        scope: eff.scope,
        scope_source: eff.source,
        scope_id: eff.scope_id.clone(),
        scope_target: eff.target.clone(),
        read_only,
    };
    let target = eff.target.clone().unwrap_or_default();
    if eff.scope == "off" {
        return with_scope("off", false, Some(format!("Tool \"{tool_name}\" is disabled by this {kind}'s connector scope ({target}: Off).")), false, read_only);
    }
    if eff.scope == "read" && !read_only {
        let operation = raw_mcp_operation_name(Some(tool_name), tool).to_uppercase();
        let composio = family == "composio"
            || tool.is_some_and(|tool| tool.at("sourceMeta").at("kind") == "composio" || tool.at("sourceMeta").at("isComposio") == true)
            || tool_name.starts_with("composio__");
        // The outer batch call passes only because every item of it is checked before it runs.
        if allow_multi_execute_outer && operation == "COMPOSIO_MULTI_EXECUTE_TOOL" && composio {
            return with_scope(baseline, true, None, true, false);
        }
        let reason = format!("Tool \"{tool_name}\" requires Write access, but this {kind}'s connector scope is set to Read only ({target}).");
        return with_scope("off", false, Some(reason), false, read_only);
    }
    with_scope(baseline, true, None, false, read_only)
}

/// How a task finds the definition of a tool it runs inside another one.
pub type InnerLookup = dyn Fn(&str) -> Option<Value>;

/// Every inner tool of a Composio batch, checked before it runs. Nothing unknown passes.
pub struct Batch<'a> {
    pub tools: &'a [Value],
    /// Adds what a server says of an operation (`annotations`).
    pub inner_tool_lookup: Option<&'a InnerLookup>,
    pub server_family: Option<&'a str>,
}

/// One inner call that was refused.
#[derive(Clone, Debug, PartialEq)]
pub struct Blocked {
    pub slug: String,
    pub target: String,
    pub reason: String,
}

impl Blocked {
    pub fn to_json(&self) -> Value {
        json!({"slug": self.slug, "target": self.target, "reason": self.reason})
    }
}

/// Checks each inner call of a `COMPOSIO_MULTI_EXECUTE_TOOL` batch against the scopes and Background
/// Sync. `args` are the batch's arguments.
pub fn evaluate_composio_multi_execute_scopes(scene: &Scene, lookup: &dyn Lookup, bot: &str, args: &Value, with: &Batch) -> Vec<Blocked> {
    let has_tools = args.at("tools").is_array();
    let items: &[Value] = args.at("tools").as_array().map_or(&[], Vec::as_slice);
    let mut blocked = Vec::new();
    let mut outer: Vec<String> = vec!["composio".into(), "mcp".into()];
    outer.extend(with.server_family.map(str::to_owned));
    let scopes = connector_scopes(scene, lookup);
    let outer_scope = resolve_effective_connector_scope(&outer, &scopes).scope;
    if !has_tools || items.is_empty() {
        if outer_scope == "off" || outer_scope == "read" || has_narrowing_composio_scope(&scopes) {
            blocked.push(Blocked {
                slug: "(empty)".into(),
                target: "composio".into(),
                reason: "COMPOSIO_MULTI_EXECUTE_TOOL requires a non-empty tools array when a Composio or MCP connector scope is active.".into(),
            });
        }
        return blocked;
    }
    for item in items {
        let first = ["tool_slug", "toolSlug", "slug", "name"].iter().map(|key| item.at(key)).find(|value| !value.is_null());
        let slug = first.map_or_else(String::new, |value| js::trim(&js::string(value)).to_owned());
        if slug.is_empty() {
            blocked.push(Blocked {
                slug: "(missing)".into(),
                target: "composio".into(),
                reason: "Missing inner tool_slug in COMPOSIO_MULTI_EXECUTE_TOOL batch.".into(),
            });
            continue;
        }
        if raw_mcp_operation_name(Some(&slug), None).to_uppercase() == "COMPOSIO_MULTI_EXECUTE_TOOL" {
            blocked.push(Blocked { slug, target: "composio".into(), reason: "Nested COMPOSIO_MULTI_EXECUTE_TOOL calls are not allowed.".into() });
            continue;
        }
        let operation = raw_mcp_operation_name(Some(&slug), None);
        let proxy = format!("composio__{operation}");
        let toolkit = crate::scope::composio_toolkit_from_slug(Some(&operation), None);
        let meta = with.inner_tool_lookup.and_then(|lookup| lookup(&operation));
        let mut source_meta = json!({"kind": "composio", "isComposio": true, "operation": operation});
        if let Some(family) = with.server_family {
            source_meta.as_object_mut().map(|meta| meta.insert("serverFamily".into(), family.into()));
        }
        let mut tool = json!({"name": proxy, "family": "composio", "sourceMeta": source_meta});
        if let Some(annotations) = meta.as_ref().map(|meta| meta.at("annotations")).filter(|annotations| bk_base::json::truthy(annotations)) {
            tool.as_object_mut().map(|tool| tool.insert("annotations".into(), annotations.clone()));
        }
        let decision =
            evaluate(scene, lookup, &Ask { bot, tool_name: &proxy, tool: Some(&tool), catalog: None, allow_multi_execute_outer: false, listing: None });
        if !decision.allowed {
            let target = if toolkit.is_empty() { "composio".to_owned() } else { format!("composio:{toolkit}") };
            blocked.push(Blocked { slug, target, reason: decision.reason.unwrap_or_default() });
        }
    }
    blocked
}

/// "always", "deferred", "off" or "denied" for one tool, as the host decides it for a bot's turn:
/// the plugin profile and the reviewer's limits first, then [`evaluate`].
#[allow(clippy::too_many_arguments)]
pub fn policy_for(
    scene: &Scene,
    lookup: &dyn Lookup,
    bot: &str,
    tool_name: &str,
    tool: Option<&Value>,
    family: Option<&str>,
    listing: Option<&Listing>,
    catalog_family: &dyn Fn(&str) -> Option<String>,
) -> &'static str {
    if let Some(profile) = &scene.task.plugin_tools
        && !profile.contains(&tool_name.to_lowercase())
    {
        return "denied";
    }
    if (scene.task.read_only_worker || scene.card.truthy("readOnlyWorker")) && !READ_ONLY_WORKER_TOOLS.contains(&tool_name) {
        return "denied";
    }
    let family = match family {
        Some(family) => crate::families::normalize_family_id(family).unwrap_or_else(|| family.to_owned()),
        None => catalog_family(tool_name).unwrap_or_else(|| family_for_tool(Some(tool_name), None, None)),
    };
    let made;
    let tool = match tool {
        Some(tool) => Some(tool),
        None => {
            made = json!({"name": tool_name, "family": family});
            Some(&made)
        }
    };
    evaluate(scene, lookup, &Ask { bot, tool_name, tool, catalog: None, allow_multi_execute_outer: true, listing }).setting
}
