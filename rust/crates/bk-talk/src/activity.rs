//! A turn's tool calls as steps of its run. Follows desktop/activity.mjs, with the little it takes
//! from link/activity-steps.mjs (`backgroundShell`) and link/apple-home.mjs (`isHomeTool`,
//! `homeReceipt`).
//!
//! Provider instance ids and tool-call ids can differ, so some facts are kept apart from the saved
//! run for as long as the turn lasts (the JavaScript's `WeakMap`s by run and by step): they are
//! [`Track`], which a [`Live`] holds.

use std::{
    borrow::Cow,
    collections::{HashMap, HashSet},
};

use bk_base::{Json, Map, Value, js, json::JsonMut, json::truthy, now_ms};
use bk_state::{Rows, Run, Step};

use crate::{
    Live,
    display::display_value,
    rx::pattern,
    time_location::{is_location_tool_name, redact_location_step_input, redact_location_step_output},
    util::{Fields, same},
};

pattern!(HOME_TOOL, i, r"(?:^|[_-])phone_home_(?:list|status|control|set|run_scene)$");
pattern!(PRIVATE_READ, r"(?:^|[_-])(?:shared_todos|active_work)$");
pattern!(CODE_MODE, r"(?:^|[_-])execute$");
pattern!(LIVE_UPDATE, r"(?:^|[_-])work_interject$");
pattern!(WIDGET_TOOL, r"(?:^|[_-])render_widget$");
pattern!(TOOL_CALL_WRAPPER, i, r"^(?:mcp__botkins__?|botkins[_-])?tool_call$");
pattern!(REACTION, r"^(?:mcp__botkins__|botkins[_-])?react$");
pattern!(SHELL_TOOL, i, r"^(bash|powershell|shell|terminal|run_command)$");
pattern!(CONTRAST_ISSUE, r"\b(light|dark|tinted) contrast \d{1,2}\.\d{2}:1\b");
pattern!(PRIVATE_CODE, i, r"phone_home_|delegate_teammate");
pattern!(DELEGATE_TOOL, i, r"^(?:mcp__botkins__?|botkins[_-])?delegate_teammate$");

const LOOKUP_TOOLS: [&str; 3] = ["tool_search", "tool_get", "toolsearch"];

/// Whether a tool is one of the Apple Home tools. Their input and output stay on the phone.
pub fn is_home_tool(name: &str) -> bool {
    HOME_TOOL.is_match(js::trim(name))
}

/// Only the separately authorized worker view can display delegation
/// payloads. A plain step and any enclosing code must not echo them.
pub fn private_step_text(name: &str) -> bool {
    is_home_tool(name) || DELEGATE_TOOL.is_match(js::trim(name))
}

/// Whether a shell tool was asked to run in the background: a command that is not waited for.
pub fn background_shell(name: &str, source: Option<&str>, args: Option<&Value>) -> bool {
    source.is_none_or(str::is_empty)
        && SHELL_TOOL.is_match(name)
        && args.is_some_and(|args| args.yes("run_in_background") || args.text("mode") == Some("async") || args.yes("detach"))
}

/// A step as it may be shown to people invited after a private turn: without its words.
fn private_receipt(step: &Value) -> Value {
    let mut receipt = step.as_object().cloned().unwrap_or_default();
    for key in ["input", "output", "progress", "more"] {
        receipt.shift_remove(key);
    }
    match step.get("name") {
        Some(name) => receipt.insert("label".into(), name.clone()),
        None => receipt.shift_remove("label"),
    };
    Value::Object(receipt)
}

fn private_read(name: &str) -> bool {
    private_step_text(name) || PRIVATE_READ.is_match(name)
}

fn live_update(name: &str) -> bool {
    LIVE_UPDATE.is_match(name)
}

fn widget_tool(name: &str) -> bool {
    WIDGET_TOOL.is_match(name)
}

fn code_mode(name: &str) -> bool {
    CODE_MODE.is_match(name)
}

/// A tool call that was unpacked from Botkins' wrapper.
struct Inner {
    name: String,
    args: Value,
}

/// A card of the rail that waits for the step that made it.
#[derive(Clone, Debug)]
struct PendingRail {
    /// "teamwork" or "taskHandoffs".
    list: String,
    index: usize,
    tool_name: String,
    input: String,
}

#[derive(Clone, Debug, PartialEq)]
struct Expanded {
    inner_ids: Vec<String>,
    home: bool,
}

/// What the activity record knows of a run that its saved form does not.
#[derive(Clone, Debug, Default)]
pub struct Track {
    /// A provider's instance id to the tool-call id of the helper it runs.
    owners: HashMap<String, String>,
    /// Steps of a helper whose instance was not known yet, by step id.
    pending_owners: HashMap<String, String>,
    /// Rail cards whose tool ran over MCP without a toolCallId (matched on the next start/complete).
    pending_rail: Vec<PendingRail>,
    /// The tool_call bridge emits its own events for the calls inside a batch.
    bridge_managed: bool,
    /// For a run that is not bridge-managed (a replay): the steps made from an outer tool_call.
    expanded: HashMap<String, Expanded>,
    /// Steps of Code Mode that read something private.
    private_wrappers: HashSet<String>,
}

/// On this run the tool_call bridge emits the inner tool events itself, so the outer events are ignored.
pub fn mark_bridge_managed(live: &mut Live) {
    live.track.bridge_managed = true;
}

/// Whether a tool name is one of the read-only lookups.
pub fn is_lookup_tool_name(name: &str) -> bool {
    LOOKUP_TOOLS.contains(&name.to_lowercase().as_str())
}

fn reaction_named(name: &str, source: Option<&str>) -> bool {
    source.is_none_or(|source| source.is_empty() || source == "botkins") && REACTION.is_match(name)
}

/// Whether a step is the bot reacting to a message.
pub fn is_reaction_step(step: &Step) -> bool {
    reaction_named(step.name.as_deref().unwrap_or("undefined"), step.extra.text("source"))
}

/// A run without the bot's reactions, which is what its summary is made of.
pub fn without_reactions(run: &Run) -> Cow<'_, Run> {
    if !run.steps.iter().any(is_reaction_step) {
        return Cow::Borrowed(run);
    }
    let steps: Vec<Step> = run.steps.iter().filter(|step| !is_reaction_step(step)).cloned().collect();
    let mut shown = run.clone();
    if let Some(Value::Array(names)) = shown.extra.get_mut("usedTools") {
        names.retain(|name| !reaction_named(&js::string(name), None) || steps.iter().any(|step| step.name.as_deref() == name.as_str()));
    }
    shown.steps = Rows::from(steps);
    Cow::Owned(shown)
}

fn is_tool_call_wrapper(name: &str, source: Option<&str>) -> bool {
    source.is_none_or(|source| source.is_empty() || source == "botkins") && TOOL_CALL_WRAPPER.is_match(name)
}

/// Whether a started tool call is the bot reacting (or only reacting, in a batch).
pub fn is_reaction_call(data: &Value) -> bool {
    let name = first_text(data, &["mcpToolName", "toolName"]).unwrap_or_default();
    let source = data.text("mcpServerName");
    if !is_tool_call_wrapper(&name, source) {
        return reaction_named(&name, source);
    }
    let calls = unpack_tool_call_args(data.get("arguments"));
    !calls.is_empty() && calls.iter().all(|call| reaction_named(&call.name, None))
}

/// The first of these fields that has words (`a || b`).
fn first_text(data: &Value, keys: &[&str]) -> Option<String> {
    keys.iter().find(|key| data.truthy(key)).map(|key| js::string(data.at(key)))
}

/// The step's tool name as text, empty when it has none (`step.name ?? ""`).
fn name_of(step: &Value) -> String {
    if step.at("name").is_null() { String::new() } else { js::string(step.at("name")) }
}

fn value_needs_strip(step: &Value) -> bool {
    value_is_reaction(step) || private_step_text(&name_of(step))
}

fn value_is_reaction(step: &Value) -> bool {
    step.has("name") && reaction_named(&js::string(step.at("name")), step.text("source"))
}

fn strip_item(item: &Value) -> Value {
    if !item.list("steps").iter().any(value_needs_strip) {
        return item.clone();
    }
    let steps: Vec<Value> = item
        .list("steps")
        .iter()
        .filter(|step| !value_is_reaction(step))
        .map(|step| if private_step_text(&name_of(step)) { private_receipt(step) } else { step.clone() })
        .collect();
    let mut stripped = item.as_object().cloned().unwrap_or_default();
    if item.at("usedTools").is_array() {
        let kept: Vec<Value> = item
            .list("usedTools")
            .iter()
            .filter(|name| !(reaction_named(&js::string(name), None)) || steps.iter().any(|step| same(step.at("name"), name)))
            .cloned()
            .collect();
        stripped.insert("usedTools".into(), Value::Array(kept));
    }
    stripped.insert("steps".into(), Value::Array(steps));
    Value::Object(stripped)
}

/// A delegated tool, its worker and any children that worked for it.
/// Both the live display and requests for individual steps use these ids.
pub fn delegated_ids(run: &impl Json) -> HashSet<&str> {
    let mut ids = HashSet::new();
    for ask in run.list("teamwork").iter().filter(|ask| ask.yes("delegated")) {
        ids.extend(ask.filled("id"));
        ids.extend(ask.filled("toolCallId"));
    }
    if !ids.is_empty() {
        loop {
            let count = ids.len();
            for agent in run.list("agents") {
                if agent.filled("parentAgentId").is_some_and(|id| ids.contains(id)) {
                    ids.extend(agent.filled("id"));
                }
            }
            if ids.len() == count {
                break;
            }
        }
    }
    ids
}

/// Activity is cached independently of who is looking at the chat.
/// Keep routing and status for the rail. The worker view rechecks access
/// before returning prompts, results, direct messages and nested steps.
fn delegation_receipts(source: &Value, shown: &mut Value) {
    if !source.list("teamwork").iter().any(|ask| ask.yes("delegated")) {
        return;
    }
    let ids = delegated_ids(source);
    for ask in shown.list_mut("teamwork").iter_mut().filter(|ask| ask.yes("delegated")) {
        ask.fields().retain(|key, _| {
            matches!(key.as_str(), "id" | "threadId" | "delegated" | "toolCallId" | "botId" | "fromBotId" | "status" | "started" | "finished")
        });
    }
    for list in ["agents", "steps"] {
        let Some(items) = shown.get_mut(list).and_then(Value::as_array_mut) else { continue };
        for item in items {
            if ["id", "agentId", "parentAgentId"].iter().any(|key| item.filled(key).is_some_and(|id| ids.contains(id))) {
                item.fields()
                    .retain(|key, _| matches!(key.as_str(), "id" | "agentId" | "parentAgentId" | "childWork" | "name" | "status" | "started" | "finished"));
            }
        }
    }
}

/// A run as it goes on the wire: without the bot's reactions and without the words of private tools.
/// `run` is the run with its steps (`Run::whole`).
pub fn visible_activity_value(source: &Value) -> Value {
    // Only resolved display content belongs on the wire. The original design and unreferenced
    // readings stay on the host for the next refresh.
    let mut run = source.clone();
    delegation_receipts(source, &mut run);
    if run.list("cards").iter().any(|card| card.at("widget").truthy("layout")) {
        let cards: Vec<Value> = run
            .list("cards")
            .iter()
            .map(|card| {
                if !card.at("widget").truthy("layout") {
                    return card.clone();
                }
                let mut widget = card.at("widget").as_object().cloned().unwrap_or_default();
                widget.shift_remove("layout");
                widget.shift_remove("data");
                let mut changed = card.as_object().cloned().unwrap_or_default();
                changed.insert("widget".into(), Value::Object(widget));
                Value::Object(changed)
            })
            .collect();
        run.put("cards", cards);
    }
    let mut visible = strip_item(&run);
    if !run.list("teamwork").iter().any(|ask| ask.list("steps").iter().any(value_needs_strip)) {
        return visible;
    }
    let teamwork: Vec<Value> = run.list("teamwork").iter().map(strip_item).collect();
    visible.put("teamwork", teamwork);
    visible
}

/// [`visible_activity_value`] of a run.
pub fn visible_activity(run: &Run) -> Value {
    visible_activity_value(&run.whole())
}

fn unpack_tool_call_args(args: Option<&Value>) -> Vec<Inner> {
    let Some(args) = args.filter(|args| args.is_object()) else { return Vec::new() };
    let object_or_empty = |value: &Value| if value.is_object() { value.clone() } else { Value::Object(Map::new()) };
    if !args.list("calls").is_empty() {
        return args
            .list("calls")
            .iter()
            .filter(|entry| entry.text("name").is_some_and(|name| !js::trim(name).is_empty()))
            .map(|entry| Inner { name: js::trim(entry.text("name").unwrap_or_default()).to_owned(), args: object_or_empty(entry.at("args")) })
            .collect();
    }
    match args.text("name").filter(|name| !js::trim(name).is_empty()) {
        Some(name) => vec![Inner { name: js::trim(name).to_owned(), args: object_or_empty(args.at("args")) }],
        None => Vec::new(),
    }
}

fn parse_batch_outputs(raw: Option<&Value>, count: usize) -> Vec<Value> {
    let Some(raw) = raw.filter(|raw| !raw.is_null()) else { return Vec::new() };
    let parsed = match raw {
        Value::String(text) => match serde_json::from_str::<Value>(text) {
            Ok(parsed) => parsed,
            Err(_) => return Vec::new(),
        },
        other => other.clone(),
    };
    parsed.list("results").iter().take(count).cloned().collect()
}

/// The helper a provider's instance runs, as its tool-call id.
pub fn helper_id(run: &Run, live: &Live, instance: &str) -> Option<String> {
    live.track
        .owners
        .get(instance)
        .cloned()
        .or_else(|| run.extra.list("agents").iter().find(|agent| agent.text("id") == Some(instance)).and_then(|agent| agent.text("id")).map(str::to_owned))
}

/// Notes which helper a provider's instance runs, and gives its steps that were waiting to a owner.
pub fn associate_helper(run: &mut Run, live: &mut Live, instance: &str, tool_call_id: &str) {
    if instance.is_empty() || tool_call_id.is_empty() {
        return;
    }
    live.track.owners.insert(instance.to_owned(), tool_call_id.to_owned());
    let waiting: Vec<(usize, String)> = run
        .steps
        .iter()
        .enumerate()
        .filter(|(_, step)| live.track.pending_owners.get(&step.id).is_some_and(|owner| owner == instance))
        .map(|(index, step)| (index, step.id.clone()))
        .collect();
    for (index, id) in waiting {
        if let Some(step) = run.steps.get_mut(index) {
            step.extra.insert("agentId".into(), tool_call_id.into());
        }
        live.track.pending_owners.remove(&id);
    }
}

/// How a rail card finds the tool step that made it.
#[derive(Clone, Copy, Debug, Default)]
pub struct Binding<'a> {
    /// The tool's name.
    pub tool_name: Option<&'a str>,
    /// The id of the call.
    pub tool_call_id: Option<&'a str>,
    /// The call's arguments.
    pub args: Option<&'a Value>,
}

fn used_rail_step_ids(run: &Run) -> HashSet<String> {
    ["teamwork", "taskHandoffs"].iter().flat_map(|list| run.extra.list(list)).filter_map(|item| item.filled("toolCallId")).map(str::to_owned).collect()
}

fn find_matching_running_step(run: &Run, tool_name: &str, args: Option<&Value>) -> Option<String> {
    let name = tool_name.to_lowercase();
    if name.is_empty() {
        return None;
    }
    let used = used_rail_step_ids(run);
    let candidates: Vec<&Step> = run
        .steps
        .iter()
        .filter(|step| {
            !super::activity_model::has_source(step)
                && step.status.as_deref() == Some("Running")
                && !used.contains(&step.id)
                && step.name.as_deref().unwrap_or_default().to_lowercase() == name
        })
        .collect();
    if let [only] = candidates.as_slice() {
        return Some(only.id.clone());
    }
    if candidates.len() > 1 && args.is_some_and(truthy) {
        let serialized = display_value(args, 12000);
        let exact: Vec<&&Step> = candidates.iter().filter(|step| step.input.as_deref() == Some(serialized.as_str())).collect();
        if let [only] = exact.as_slice() {
            return Some(only.id.clone());
        }
    }
    None
}

fn set_rail_tool_call(run: &mut Run, list: &str, index: usize, id: &str) {
    if let Some(entry) = run.extra.list_mut(list).get_mut(index).and_then(Value::as_object_mut) {
        entry.insert("toolCallId".into(), id.into());
    }
}

/// Links a rail card (`run.teamwork` or `run.taskHandoffs`, by list and place) to the exact tool step
/// that created it. Copilot supplies `toolCallId` directly; MCP bridge providers don't pass it in
/// tools/call, so the card is bound to the uniquely matching step in flight (or waits until it arrives).
pub fn bind_rail_step(run: &mut Run, live: &mut Live, list: &str, index: usize, binding: Binding<'_>) {
    if let Some(id) = binding.tool_call_id.filter(|id| !id.is_empty()) {
        set_rail_tool_call(run, list, index, id);
        return;
    }
    if let Some(id) = find_matching_running_step(run, binding.tool_name.unwrap_or_default(), binding.args) {
        set_rail_tool_call(run, list, index, &id);
        return;
    }
    live.track.pending_rail.push(PendingRail {
        list: list.to_owned(),
        index,
        tool_name: binding.tool_name.unwrap_or_default().to_owned(),
        input: binding.args.filter(|args| truthy(args)).map_or_else(String::new, |args| display_value(Some(args), 12000)),
    });
}

fn resolve_pending_rail_entries(run: &mut Run, track: &mut Track, step_index: usize) {
    if track.pending_rail.is_empty() {
        return;
    }
    let Some(step) = run.steps.get(step_index) else { return };
    if super::activity_model::has_source(step) {
        return;
    }
    let name = step.name.as_deref().unwrap_or_default().to_lowercase();
    if used_rail_step_ids(run).contains(&step.id) {
        return;
    }
    let (id, input) = (step.id.clone(), step.input.clone().unwrap_or_default());
    let waiting = |run: &Run, pending: &PendingRail| run.extra.list(&pending.list).get(pending.index).is_none_or(|entry| !entry.truthy("toolCallId"));
    let same_tool: Vec<usize> = track
        .pending_rail
        .iter()
        .enumerate()
        .filter(|(_, pending)| waiting(run, pending) && pending.tool_name.to_lowercase() == name)
        .map(|(at, _)| at)
        .collect();
    let exact = same_tool.iter().copied().find(|&at| !track.pending_rail[at].input.is_empty() && track.pending_rail[at].input == input);
    let chosen = exact.or_else(|| if same_tool.len() == 1 { same_tool.first().copied() } else { None });
    if let Some(at) = chosen {
        let pending = track.pending_rail.remove(at);
        set_rail_tool_call(run, &pending.list, pending.index, &id);
    }
}

fn tool_label(name: &str, args: Option<&Value>) -> String {
    if private_step_text(name) {
        return name.to_owned();
    }
    if live_update(name) {
        return "Sending live update".into();
    }
    let Some(args) = args.filter(|args| args.is_object() || args.is_array()) else { return name.to_owned() };
    let detail =
        ["description", "intention", "command", "query", "url", "path", "file_path", "filename"].iter().map(|key| args.at(key)).find(|value| truthy(value));
    let Some(detail) = detail.and_then(Value::as_str) else { return name.to_owned() };
    let shown = if args.text("command") == Some(detail) { crate::activity_model::command_shown(detail) } else { detail };
    js::head(shown.split('\n').next().unwrap_or_default(), 180).to_owned()
}

fn object_keys(value: &Value) -> Vec<Value> {
    match value {
        Value::Object(map) => map.keys().cloned().map(Value::from).collect(),
        Value::Array(items) => (0..items.len()).map(|at| Value::from(at.to_string())).collect(),
        Value::String(text) => (0..js::len(text)).map(|at| Value::from(at.to_string())).collect(),
        _ => Vec::new(),
    }
}

/// What a step keeps of its input. `clean` hides secrets.
fn step_input(name: &str, args: Option<&Value>, clean: &dyn Fn(String) -> String) -> String {
    let field = |key: &str| args.map_or(&Value::Null, |args| args.at(key));
    if private_step_text(name)
        || (code_mode(name)
            && PRIVATE_CODE.is_match(&if args.is_some_and(|args| args.has("code")) { js::string(field("code")) } else { "undefined".to_owned() }))
    {
        return String::new();
    }
    if widget_tool(name) {
        let layout = field("layout");
        let sizes = if args.is_some_and(|args| args.has("layout")) {
            Some(if truthy(layout) { Value::Array(object_keys(layout)) } else { layout.clone() })
        } else {
            None
        };
        let shown = Fields::new().maybe("title", args.filter(|args| args.has("title")).map(|_| field("title").clone())).maybe("sizes", sizes).value();
        return clean(display_value(Some(&shown), 256));
    }
    if live_update(name) {
        let shown = Fields::new().maybe("message", args.filter(|args| args.has("message")).map(|_| field("message").clone())).value();
        return clean(display_value(Some(&shown), 12000));
    }
    if is_location_tool_name(name) {
        return redact_location_step_input(name, args).as_str().unwrap_or_default().to_owned();
    }
    clean(display_value(args, 12000))
}

fn step_output(name: &str, value: &Value) -> String {
    if widget_tool(name) {
        // A contrast failure quotes a bound reading. Keep the reason, not the reading or any
        // private image parts, in the activity history.
        let Some(text) = value.as_str() else { return "Widget request failed.".into() };
        if let Some(issue) = CONTRAST_ISSUE.captures(text) {
            return format!("Widget text failed the {} contrast check.", &issue[1]);
        }
        if text.contains("image/png") {
            return "Widget request failed.".into();
        }
    }
    display_value(Some(value), 12000)
}

fn update_receipt(step: &mut Step) {
    if live_update(step.name.as_deref().unwrap_or_default()) {
        step.label = Some(if step.status.as_deref() == Some("Done") { "Live update accepted" } else { "Live update not accepted" }.into());
    }
}

fn omit_result(track: &Track, step: &Step) -> bool {
    let name = step.name.as_deref().unwrap_or_default();
    private_read(name) || track.private_wrappers.contains(&step.id) || (widget_tool(name) && step.status.as_deref() != Some("Failed"))
}

/// What a finished call says, from the error, else the result's content, else its detail.
fn call_output(data: &Value) -> Option<&Value> {
    [data.at("error").at("message"), data.at("result").at("content"), data.at("result").at("detailedContent")].into_iter().find(|value| !value.is_null())
}

fn note_used_tool(run: &mut Run, name: &str) {
    let used = run.extra.list_mut("usedTools");
    if !used.iter().any(|seen| seen.as_str() == Some(name)) {
        used.push(name.into());
    }
}

/// Where a call came from: the server that offers the tool and the wrapper that carried it.
struct Origin<'a> {
    source: Option<&'a str>,
    via: Option<&'a str>,
}

fn started_step(
    id: &str,
    name: &str,
    owner: Option<&str>,
    args: Option<&Value>,
    Origin { source, via }: Origin,
    now: i64,
    clean: &dyn Fn(String) -> String,
) -> Step {
    let location = is_location_tool_name(name);
    let no_args = Value::Object(Map::new());
    let mut step = Step {
        id: id.to_owned(),
        name: Some(name.to_owned()),
        label: Some(clean(tool_label(name, if location { Some(&no_args) } else { args }))),
        status: Some("Running".into()),
        started: Some(now),
        input: Some(step_input(name, args, clean)),
        ..Step::default()
    };
    if let Some(owner) = owner.filter(|owner| !owner.is_empty()) {
        step.extra.insert("agentId".into(), owner.into());
    }
    if let Some(source) = source {
        step.extra.insert("source".into(), source.into());
    }
    if let Some(via) = via.filter(|via| !via.is_empty()) {
        step.extra.insert("via".into(), via.into());
    }
    if background_shell(name, source, args) {
        step.extra.insert("background".into(), true.into());
    }
    step.extra.insert("lastActivity".into(), now.into());
    step
}

fn owner_of(run: &Run, live: &Live, data: &Value, agent_id: Option<&str>) -> Option<String> {
    match data.at("parentToolCallId") {
        Value::Null => agent_id.filter(|agent| !agent.is_empty()).and_then(|agent| helper_id(run, live, agent)),
        parent => Some(js::string(parent)),
    }
}

fn step_position(run: &Run, id: &str) -> Option<usize> {
    run.steps.iter().rposition(|step| step.id == id)
}

fn step_of<'a>(run: &'a Run, id: &str) -> Option<&'a Step> {
    run.steps.get(step_position(run, id)?)
}

/// Whether the event is of Botkins' `tool_call` wrapper, and at its start the calls it carries.
fn unwrapped(kind: &str, data: &Value, expanded: bool) -> (bool, Vec<Inner>) {
    let raw = first_text(data, &["mcpToolName", "toolName"]);
    let wrapper = is_tool_call_wrapper(raw.as_deref().unwrap_or("undefined"), data.text("mcpServerName")) || expanded;
    let inner = if wrapper && kind == "tool.execution_start" { unpack_tool_call_args(data.get("arguments")) } else { Vec::new() };
    (wrapper, inner)
}

/// What the event starts to read that is private: `Some(true)` when even its input stays private.
fn private_start(kind: &str, data: &Value, inner: &[Inner]) -> Option<bool> {
    let raw = first_text(data, &["mcpToolName", "toolName"]);
    let secret = private_step_text(raw.as_deref().unwrap_or_default()) || inner.iter().any(|call| private_step_text(&call.name));
    (kind == "tool.execution_start" && (secret || private_read(raw.as_deref().unwrap_or("undefined")))).then_some(secret)
}

/// Code Mode can return a nested read through the outer execute step. It doesn't name its parent, so concurrent wrappers
/// are redacted conservatively.
fn redact_wrappers(run: &mut Run, live: &mut Live, home: bool) {
    let wrappers: Vec<usize> = run
        .steps
        .iter()
        .enumerate()
        .filter(|(_, step)| step.status.as_deref() == Some("Running") && code_mode(step.name.as_deref().unwrap_or("undefined")))
        .map(|(at, _)| at)
        .collect();
    for at in wrappers {
        let Some(step) = run.steps.get_mut(at) else { continue };
        live.track.private_wrappers.insert(step.id.clone());
        step.output = None;
        step.extra.shift_remove("progress");
        if home {
            step.input = None;
            step.label = step.name.clone();
        }
    }
}

/// What an event reads of a run, copied while the run is held: what it writes holds for as long as this does.
struct Seen {
    /// The steps it may write, by id, each as it was: the call's own, and those unpacked from it.
    steps: Vec<(String, Option<Step>)>,
    bridge_managed: bool,
    expanded: Option<Expanded>,
    /// Those of the steps that read something private.
    private: HashSet<String>,
    owner: Option<String>,
}

impl Seen {
    fn of(run: &Run, live: &Live, data: &Value, agent_id: Option<&str>) -> Self {
        let id = data.filled("toolCallId").unwrap_or_default();
        let expanded = live.track.expanded.get(id).cloned();
        let inner = expanded.iter().flat_map(|expanded| expanded.inner_ids.iter().map(String::as_str));
        let steps: Vec<(String, Option<Step>)> = std::iter::once(id).chain(inner).map(|id| (id.to_owned(), step_of(run, id).cloned())).collect();
        let private = steps.iter().filter(|(id, _)| live.track.private_wrappers.contains(id)).map(|(id, _)| id.clone()).collect();
        Self { steps, bridge_managed: live.track.bridge_managed, expanded, private, owner: owner_of(run, live, data, agent_id) }
    }

    fn holds(&self, run: &Run, live: &Live, data: &Value, agent_id: Option<&str>) -> bool {
        let id = data.filled("toolCallId").unwrap_or_default();
        self.bridge_managed == live.track.bridge_managed
            && self.expanded.as_ref() == live.track.expanded.get(id)
            && self.owner == owner_of(run, live, data, agent_id)
            && self.steps.iter().all(|(id, step)| step_of(run, id) == step.as_ref() && self.private.contains(id) == live.track.private_wrappers.contains(id))
    }
}

/// [`record_activity`] for a run that others wait for. Reading the event, formatting what is kept of it and `scrub` happen
/// while nothing is held, on copies of the steps the event writes.
///
/// `look` and `hold` take what guards the run, for a moment, and give it to what they are handed. What was worked out is
/// written only while those steps are as they were seen. Otherwise it is worked out again: what the person stopped
/// meanwhile stays stopped, and no word is kept that `scrub` has not seen.
#[allow(clippy::too_many_arguments)]
pub fn record_activity_apart(
    mut look: impl FnMut(&mut dyn FnMut(&Run, &Live)),
    mut hold: impl FnMut(&mut dyn FnMut(&mut Run, &mut Live)),
    kind: &str,
    data: &Value,
    agent_id: Option<&str>,
    notify: &mut dyn FnMut(),
    scrub: &dyn Fn(&str) -> String,
) {
    let Some(id) = data.filled("toolCallId").filter(|_| kind.starts_with("tool.")) else { return hold(&mut |_, _| {}) };
    let agent_id = agent_id.filter(|agent| !agent.is_empty());
    let mut stale = true;
    while std::mem::take(&mut stale) {
        let mut seen = None;
        look(&mut |run, live| seen = Some(Seen::of(run, live, data, agent_id)));
        let Some(seen) = seen else { return };

        // Nothing is held here. The event is recorded on a run that has its own steps and no others.
        let there: Vec<Step> = seen.steps.iter().filter_map(|(_, step)| step.clone()).collect();
        let mut run = Run { steps: Rows::from(there), ..Run::default() };
        let mut live = Live::default();
        live.track.bridge_managed = seen.bridge_managed;
        live.track.private_wrappers.clone_from(&seen.private);
        live.track.expanded.extend(seen.expanded.clone().map(|expanded| (id.to_owned(), expanded)));
        live.track.owners.extend(agent_id.map(str::to_owned).zip(seen.owner.clone()));
        let private = private_start(kind, data, &unwrapped(kind, data, seen.expanded.is_some()).1);
        let mut changed = false;
        record_activity(&mut run, &mut live, kind, data, agent_id, &mut || changed = true, Some(scrub));
        let mut after: Vec<Step> = run.steps.iter().cloned().collect();
        let mut used = run.extra.list("usedTools").to_vec();

        hold(&mut |run, held| {
            if !seen.holds(run, held, data, agent_id) {
                stale = true;
                return;
            }
            if let Some(home) = private {
                redact_wrappers(run, held, home);
            }
            let mut after = std::mem::take(&mut after);
            let new = after.split_off(seen.steps.iter().filter(|(_, step)| step.is_some()).count());
            let were = seen.steps.iter().filter_map(|(id, step)| Some((id, step.as_ref()?)));
            let mut written = Vec::new();
            for ((id, was), step) in were.zip(after) {
                if step != *was
                    && let Some(at) = step_position(run, id)
                    && let Some(kept) = run.steps.get_mut(at)
                {
                    *kept = step;
                    written.push(at);
                }
            }
            for step in new {
                written.push(run.steps.len());
                run.steps.push(step);
            }
            held.track.pending_owners.extend(live.track.pending_owners.drain());
            held.track.expanded.extend(live.track.expanded.drain());
            if kind == "tool.execution_start" {
                written.into_iter().for_each(|at| resolve_pending_rail_entries(run, &mut held.track, at));
            }
            for name in used.drain(..) {
                note_used_tool(run, &js::string(&name));
            }
            if changed {
                notify();
            }
        });
    }
}

/// Records a tool event of a session as a step of the run, and says so through `notify`.
/// `scrub` hides secrets in the words that are kept.
pub fn record_activity(
    run: &mut Run,
    live: &mut Live,
    kind: &str,
    data: &Value,
    agent_id: Option<&str>,
    notify: &mut dyn FnMut(),
    scrub: Option<&dyn Fn(&str) -> String>,
) {
    let Some(id) = data.filled("toolCallId").filter(|_| kind.starts_with("tool.")) else { return };
    let clean = |text: String| match scrub {
        Some(scrub) if !text.is_empty() => scrub(&text),
        _ => text,
    };
    let agent_id = agent_id.filter(|agent| !agent.is_empty());

    // Raw `tool_call` wrapper steps are never recorded. When the live bridge is active on this run
    // it emits inner events with `via: "tool_call"`. Otherwise (replays, tests) single and batched
    // `tool_call` events are unpacked into one step per inner call here.
    let (wrapper, inner_calls) = unwrapped(kind, data, live.track.expanded.contains_key(id));
    let private = private_start(kind, data, &inner_calls);
    let home = private == Some(true);
    if let Some(home) = private {
        redact_wrappers(run, live, home);
    }
    if wrapper {
        if live.track.bridge_managed {
            return;
        }
        if kind == "tool.execution_start" {
            if inner_calls.is_empty() || live.track.expanded.contains_key(id) {
                return;
            }
            let owner = owner_of(run, live, data, agent_id);
            let now = now_ms();
            let mut inner_ids = Vec::new();
            for (at, inner) in inner_calls.iter().enumerate() {
                let inner_id = if inner_calls.len() == 1 { format!("{id}:inner") } else { format!("{id}:inner:{at}") };
                inner_ids.push(inner_id.clone());
                let step =
                    started_step(&inner_id, &inner.name, owner.as_deref(), Some(&inner.args), Origin { source: None, via: Some("tool_call") }, now, &clean);
                if owner.as_deref().is_none_or(str::is_empty)
                    && let Some(agent) = agent_id
                {
                    live.track.pending_owners.insert(inner_id.clone(), agent.to_owned());
                }
                run.steps.push(step);
                let position = run.steps.len() - 1;
                resolve_pending_rail_entries(run, &mut live.track, position);
            }
            live.track.expanded.insert(id.to_owned(), Expanded { inner_ids, home });
            notify();
            return;
        }
        let Some(Expanded { inner_ids, home: includes_home }) = live.track.expanded.get(id).cloned().filter(|expanded| !expanded.inner_ids.is_empty()) else {
            return;
        };
        if kind == "tool.execution_complete" {
            let raw_out = call_output(data);
            let batch = if inner_ids.len() > 1 { parse_batch_outputs(raw_out, inner_ids.len()) } else { Vec::new() };
            let now = now_ms();
            for (at, inner_id) in inner_ids.iter().enumerate() {
                let Some(position) = step_position(run, inner_id) else { continue };
                if run.steps.get(position).is_some_and(|step| step.status.as_deref() == Some("Stopped")) {
                    continue;
                }
                let item = batch.get(at).filter(|item| truthy(item));
                let ok = item.map_or_else(|| data.truthy("success"), |item| !item.no("ok"));
                let Some(step) = run.steps.get_mut(position) else { continue };
                step.status = Some(
                    if ok {
                        "Done"
                    } else if data.truthy("stopped") {
                        "Stopped"
                    } else {
                        "Failed"
                    }
                    .into(),
                );
                update_receipt(step);
                step.finished = Some(now);
                // A malformed or partial batch, including another tool's private response, is not
                // copied onto every sibling step when an individual result is missing.
                let matched = !includes_home || item.is_some_and(|item| item.text("name") == step.name.as_deref());
                let out: Option<&Value> = if !matched {
                    None
                } else if let Some(item) = item {
                    Some(if item.at("error").is_null() { item.at("result") } else { item.at("error") })
                } else {
                    raw_out
                };
                let name = step.name.clone().unwrap_or_default();
                if omit_result(&live.track, step) {
                    step.output = None;
                } else if is_location_tool_name(&name) {
                    step.output = redact_location_step_output(&name, out, if ok { "ok" } else { "error" }).as_str().map(str::to_owned);
                } else if let Some(out) = out.filter(|out| !out.is_null()).filter(|_| step.output.as_deref().is_none_or(str::is_empty)) {
                    step.output = Some(clean(step_output(&name, out)));
                }
                if ok && !is_lookup_tool_name(&name) {
                    note_used_tool(run, &name);
                }
            }
            notify();
        }
        return;
    }

    let position = step_position(run, id);
    match (kind, position) {
        ("tool.execution_start", Some(at)) => {
            // A start that came before the arguments were written says more later: the arguments,
            // and which MCP server's tool it is once the harness has asked about it.
            let Some(step) = run.steps.get(at) else { return };
            if step.status.as_deref() != Some("Running") {
                return;
            }
            let name = first_text(data, &["mcpToolName", "toolName"]).or_else(|| step.name.clone()).unwrap_or_default();
            let args = data.get("arguments").filter(|args| args.as_object().is_some_and(|map| !map.is_empty()));
            let input = if live.track.private_wrappers.contains(&step.id) || private_step_text(&name) {
                Some(String::new())
            } else if args.is_some() {
                Some(step_input(&name, args, &clean))
            } else {
                step.input.clone()
            };
            let source = data.text("mcpServerName").map(str::to_owned).or_else(|| step.extra.text("source").map(str::to_owned));
            let via = data.text("via").map(str::to_owned).or_else(|| step.extra.text("via").map(str::to_owned));
            if Some(&name) == step.name.as_ref()
                && source.as_deref() == step.extra.text("source")
                && input == step.input
                && via.as_deref() == step.extra.text("via")
            {
                return;
            }
            let label = if private_step_text(&name) {
                Some(name.clone())
            } else if args.is_some() {
                let no_args = Value::Object(Map::new());
                Some(clean(tool_label(&name, if is_location_tool_name(&name) { Some(&no_args) } else { args })))
            } else {
                step.label.clone()
            };
            let Some(step) = run.steps.get_mut(at) else { return };
            if private_step_text(&name) {
                step.output = None;
                step.extra.shift_remove("progress");
            }
            step.name = Some(name);
            match source {
                Some(source) => step.extra.insert("source".into(), source.into()),
                None => step.extra.shift_remove("source"),
            };
            if let Some(via) = via.filter(|via| !via.is_empty()) {
                step.extra.insert("via".into(), via.into());
            }
            step.input = input;
            step.label = label;
            step.extra.insert("lastActivity".into(), now_ms().into());
            resolve_pending_rail_entries(run, &mut live.track, at);
            notify();
            return;
        }
        ("tool.execution_start", None) => {
            let name = first_text(data, &["mcpToolName", "toolName"]).unwrap_or_else(|| "Tool".into());
            let owner = owner_of(run, live, data, agent_id);
            let step = started_step(
                id,
                &name,
                owner.as_deref(),
                data.get("arguments"),
                Origin { source: data.text("mcpServerName"), via: data.text("via") },
                now_ms(),
                &clean,
            );
            if owner.as_deref().is_none_or(str::is_empty)
                && let Some(agent) = agent_id
            {
                live.track.pending_owners.insert(id.to_owned(), agent.to_owned());
            }
            run.steps.push(step);
            let at = run.steps.len() - 1;
            resolve_pending_rail_entries(run, &mut live.track, at);
        }
        (_, None) => return,
        ("tool.backgrounded", Some(at)) => {
            // A command that was moved to the background while it ran.
            let Some(step) = run.steps.get_mut(at) else { return };
            if step.extra.truthy("background") {
                return;
            }
            step.extra.insert("background".into(), true.into());
            step.extra.insert("lastActivity".into(), now_ms().into());
        }
        ("tool.execution_progress", Some(at)) => {
            let omit = run.steps.get(at).is_some_and(|step| omit_result(&live.track, step));
            let Some(step) = run.steps.get_mut(at) else { return };
            if !omit {
                step.extra.insert("progress".into(), clean(display_value(data.get("progressMessage"), 1200)).into());
            }
            step.extra.insert("lastActivity".into(), now_ms().into());
        }
        ("tool.shell_output", Some(at)) => {
            let omit = run.steps.get(at).is_some_and(|step| omit_result(&live.track, step));
            let Some(step) = run.steps.get_mut(at) else { return };
            if !omit {
                let said = if data.has("text") { js::string(data.at("text")) } else { "undefined".to_owned() };
                let joined = format!("{}{said}", step.output.as_deref().unwrap_or_default());
                step.output = Some(clean(js::tail(&joined, 12000).to_owned()));
            }
            step.extra.insert("lastActivity".into(), now_ms().into());
        }
        ("tool.execution_partial_result", Some(at)) => {
            let omit = run.steps.get(at).is_some_and(|step| omit_result(&live.track, step));
            let Some(step) = run.steps.get_mut(at) else { return };
            if !is_location_tool_name(step.name.as_deref().unwrap_or_default()) && !omit {
                step.output = Some(clean(display_value(data.get("partialOutput"), 12000)));
            }
            step.extra.insert("lastActivity".into(), now_ms().into());
        }
        ("tool.execution_complete", Some(at)) => {
            // The person stopped it: the harness's report of that is not another ending.
            if run.steps.get(at).is_some_and(|step| step.status.as_deref() == Some("Stopped")) {
                return;
            }
            let success = data.truthy("success");
            let output = call_output(data);
            let Some(step) = run.steps.get_mut(at) else { return };
            // `stopped`: the call was written but never ran (a harness ended its message first), so
            // it neither did anything nor failed.
            step.status = Some(
                if success {
                    "Done"
                } else if data.truthy("stopped") {
                    "Stopped"
                } else {
                    "Failed"
                }
                .into(),
            );
            update_receipt(step);
            step.finished = Some(now_ms());
            let name = step.name.clone().unwrap_or_default();
            // A widget's failure keeps its reason: whether the output stays is known only once the status is.
            if omit_result(&live.track, step) {
                step.output = None;
            } else if is_location_tool_name(&name) {
                step.output = redact_location_step_output(&name, output, if success { "ok" } else { "error" }).as_str().map(str::to_owned);
            } else if let Some(output) = output.filter(|output| truthy(output)).filter(|_| step.output.as_deref().is_none_or(str::is_empty)) {
                step.output = Some(clean(step_output(&name, output)));
            }
            if success && !is_lookup_tool_name(&name) {
                note_used_tool(run, &name);
            }
        }
        _ => return,
    }
    notify();
}

#[cfg(test)]
mod apart {
    use super::*;
    use bk_base::json;
    use std::cell::{Cell, RefCell};

    /// Records `data` on a run with one running shell step, with `meanwhile` done once between the cleaning and the write.
    fn record(kind: &str, data: Value, meanwhile: impl Fn(&mut Step)) -> Run {
        let step = Step { id: "t".into(), name: Some("shell".into()), status: Some("Running".into()), output: Some("a ".into()), ..Step::default() };
        let run = RefCell::new(Run { steps: Rows::from(vec![step]), ..Run::default() });
        let mut live = Live::default();
        let held = Cell::new(false);
        let mut meanwhile = Some(meanwhile);
        record_activity_apart(
            |look| look(&run.borrow(), &Live::default()),
            |write| {
                let mut run = run.borrow_mut();
                if let Some(meanwhile) = meanwhile.take() {
                    meanwhile(run.steps.get_mut(0).unwrap());
                }
                held.set(true);
                write(&mut run, &mut live);
                held.set(false);
            },
            kind,
            &data,
            None,
            &mut || {},
            &|text| {
                assert!(!held.get(), "cleaned while the run is held");
                text.replace("key", "[clean]")
            },
        );
        run.into_inner()
    }

    #[test]
    fn a_delegation_inside_code_cannot_echo_its_inspection_in_either_step() {
        let mut run = Run::default();
        let mut live = Live::default();
        for (kind, event) in [
            ("tool.execution_start", json!({"toolCallId":"code","toolName":"execute","arguments":{"code":"private code"}})),
            ("tool.execution_start", json!({"toolCallId":"ask","toolName":"delegate_teammate","arguments":{"action":"inspect","job_id":"private id"}})),
            ("tool.execution_complete", json!({"toolCallId":"ask","success":true,"result":{"content":"private reply"}})),
            ("tool.execution_complete", json!({"toolCallId":"code","success":true,"result":{"content":"private reply"}})),
        ] {
            record_activity(&mut run, &mut live, kind, &event, None, &mut || {}, None);
        }
        assert_eq!(run.steps.len(), 2);
        for step in run.steps.iter() {
            assert_eq!(step.status.as_deref(), Some("Done"));
            assert!(step.input.as_deref().is_none_or(str::is_empty) && step.output.is_none());
        }
        assert!(!visible_activity(&run).to_string().contains("private"));
    }

    #[test]
    fn words_that_are_new_by_the_time_of_the_write_are_cleaned_first() {
        let run = record("tool.shell_output", json!({"toolCallId": "t", "text": "key"}), |step| step.output = Some("a key ".into()));
        assert_eq!(run.steps.get(0).unwrap().output.as_deref(), Some("a [clean] [clean]"));
    }

    #[test]
    fn what_was_stopped_while_its_result_was_cleaned_stays_stopped() {
        let data = json!({"toolCallId": "t", "success": true, "result": {"content": "key"}});
        let run = record("tool.execution_complete", data, |step| step.status = Some("Stopped".into()));
        let step = run.steps.get(0).unwrap();
        assert_eq!((step.status.as_deref(), step.output.as_deref(), run.extra.list("usedTools").len()), (Some("Stopped"), Some("a "), 0));
    }

    #[test]
    fn it_writes_what_record_activity_writes() {
        let call = |kind: &str, id: &str, mut data: Value| {
            data.put("toolCallId", id);
            (kind.to_owned(), data)
        };
        let batch = json!({"calls": [{"name": "fetch", "args": {"url": "key"}}, {"name": "work_interject", "args": {"message": "key"}}]});
        let answers = json!({"results": [{"name": "fetch", "ok": true, "result": "key"}, {"name": "work_interject", "ok": false, "error": "no"}]});
        let events = [
            call("tool.execution_start", "a", json!({"toolName": "tool_call", "arguments": batch})),
            call("tool.execution_start", "b", json!({"toolName": "execute", "arguments": {"code": "key"}})),
            call("tool.execution_partial_result", "b", json!({"partialOutput": "key"})),
            call("tool.execution_progress", "b", json!({"progressMessage": "key"})),
            call("tool.execution_start", "c", json!({"toolName": "shared_todos", "arguments": {}})),
            call("tool.execution_complete", "a", json!({"success": true, "result": {"content": answers.to_string()}})),
            call("tool.execution_start", "d", json!({"toolName": "shell"})),
            call("tool.execution_start", "d", json!({"toolName": "shell", "arguments": {"command": "key", "mode": "async"}})),
            call("tool.backgrounded", "d", json!({})),
            call("tool.shell_output", "d", json!({"text": "key"})),
            call("tool.execution_complete", "d", json!({"success": false, "error": {"message": "key"}})),
            call("tool.execution_complete", "b", json!({"success": true, "result": {"content": "key"}})),
            call("tool.execution_complete", "gone", json!({"success": true})),
        ];
        let recorded = |apart: bool| {
            let run = RefCell::new(Run::default());
            run.borrow_mut().extra.put("teamwork", json!([{}]));
            let live = RefCell::new(Live::default());
            bind_rail_step(&mut run.borrow_mut(), &mut live.borrow_mut(), "teamwork", 0, Binding { tool_name: Some("shell"), ..Binding::default() });
            let mut said = 0;
            let clean = |text: &str| text.replace("key", "[clean]");
            for (kind, data) in &events {
                let notify = &mut || said += 1;
                if apart {
                    record_activity_apart(
                        |look| look(&run.borrow(), &live.borrow()),
                        |write| write(&mut run.borrow_mut(), &mut live.borrow_mut()),
                        kind,
                        data,
                        Some("helper"),
                        notify,
                        &clean,
                    );
                } else {
                    record_activity(&mut run.borrow_mut(), &mut live.borrow_mut(), kind, data, Some("helper"), notify, Some(&clean));
                }
            }
            let (run, live) = (run.into_inner(), live.into_inner());
            let steps: Vec<Value> = run
                .steps
                .iter()
                .map(|step| {
                    let mut step = Value::Object(bk_state::Doc::to_map(step));
                    ["started", "finished", "lastActivity"].into_iter().for_each(|time| _ = step.as_object_mut().unwrap().shift_remove(time));
                    step
                })
                .collect();
            let track = &live.track;
            let kept = (&track.pending_owners, &track.private_wrappers, &track.expanded, track.pending_rail.len());
            (steps, Value::Object(run.extra.clone()), format!("{kept:?}").len(), said)
        };
        let (apart, plain) = (recorded(true), recorded(false));
        assert_eq!(apart, plain);
        assert_eq!(apart.1.list("teamwork")[0].text("toolCallId"), Some("d"), "the card found its step");
    }
}
