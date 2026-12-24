//! The bots' tools for standalone hooks. It follows `hook-tools.mjs`.
//!
//! A person can ask a bot in plain words ("format TypeScript files after every edit") and the bot proposes the hook. Anything that would
//! run a command, or let a command run at a new event, goes on a card that shows the whole command, and nothing is saved without the
//! person's yes. Listing, reading the history and switching a hook off never run anything and need no card. Owner only; never in a turn
//! nobody watches.
//!
//! What the provider wraps (a tool's registration) is left to the caller: [`hook_tool_specs`] gives each tool's name, family, words and
//! parameters, and [`HookTools::call`] does what its handler does.

use std::sync::Arc;

use async_trait::async_trait;
use bk_base::json::{Json, truthy};
use bk_base::{Error, Map, Result, Value, js, json};

use crate::hooks::{Hooks, hook_event, hook_events, normalize_hook};
use crate::script_commands::shown_script;
use crate::shown::shown_text;

/// What a tool answers when the person says no.
pub const REFUSED: &str = "The person declined.";
const EVENT_WORDS: &str = "sessionStart (once when a session opens), userPromptSubmitted (each message), preToolUse (before each tool call: can deny it or change arguments), postToolUse (after a tool call worked: good for formatters and linters), postToolUseFailure, agentStop (the bot finishes; can send it back to work, at most 3 times), subagentStart, subagentStop, sessionEnd, errorOccurred";

/// The tool names, in the order they are offered.
pub const HOOK_TOOL_NAMES: [&str; 7] = ["hook_list", "hook_runs", "hook_add", "hook_update", "hook_test", "hook_disable", "hook_delete"];

/// Whether a turn is offered the hook tools: only one that somebody watches, in a chat that is not a helper's, and not a scheduled, panel,
/// task, reaction, workflow or proactive-check turn.
pub fn hook_tools_offered(chat: &Value, run: Option<&Value>, task: Option<&Value>) -> bool {
    let (Some(run), Some(task)) = (run, task) else { return false };
    let scheduled = run.has("scheduleId") && !run.at("scheduleId").is_null();
    !(truthy(chat.at("helper"))
        || scheduled
        || truthy(run.at("panelId"))
        || truthy(run.at("taskId"))
        || truthy(run.at("reaction"))
        || truthy(run.at("workflowRunId"))
        || truthy(run.at("recovery").at("proactiveCheck"))
        || truthy(task.at("unattended")))
}

/// A hook as the tools show it.
pub fn hook_view(row: &Value) -> Value {
    let mut view = json!({ "id": row.at("id"), "name": row.at("name") });
    if truthy(row.at("description")) {
        view["description"] = row.at("description").clone();
    }
    view["event"] = row.at("event").clone();
    view["command"] = row.at("command").clone();
    if truthy(row.at("conditions")) {
        view["conditions"] = row.at("conditions").clone();
    }
    view["bots"] = row.at("bots").clone();
    view["timeoutSec"] = row.at("timeoutSec").clone();
    view["enabled"] = json!(row.at("enabled") != &Value::Bool(false));
    let last = row.at("lastRun");
    if truthy(last) {
        let started = js::to_number(last.at("started"));
        let mut run =
            json!({ "outcome": last.at("outcome"), "started": if started.is_finite() { json!(bk_base::time::iso(started as i64)) } else { Value::Null } });
        if truthy(last.at("error")) {
            run["error"] = last.at("error").clone();
        }
        view["lastRun"] = run;
    }
    view
}

/// A hook as the card shows it: every field that decides what runs, and the command whole. `bot_name` says the name of a bot by its id.
pub fn card_detail(hook: &Map, before: Option<&Map>, bot_name: &dyn Fn(&str) -> Option<String>) -> String {
    let bots = if hook.at("bots") == "all" {
        "All bots, including bots added later".to_owned()
    } else {
        hook.at("bots")
            .as_array()
            .into_iter()
            .flatten()
            .map(|id| {
                let id = id.as_str().unwrap_or_default();
                shown_text(&bot_name(id).unwrap_or_else(|| id.to_owned()))
            })
            .collect::<Vec<_>>()
            .join(", ")
    };
    let listed =
        |key: &str| hook.at("conditions").at(key).as_array().map(|items| items.iter().filter_map(Value::as_str).map(shown_text).collect::<Vec<_>>().join(", "));
    let mut parts: Vec<String> = Vec::new();
    if let Some(tools) = listed("tools").filter(|_| truthy(hook.at("conditions").at("tools"))) {
        parts.push(format!("tools {tools}"));
    }
    if let Some(files) = listed("files").filter(|_| truthy(hook.at("conditions").at("files"))) {
        parts.push(format!("files {files}"));
    }
    let conditions = parts.join("; ");
    let command = hook.at("command").as_str().unwrap_or_default();
    let mut text = format!(
        "This command runs on this computer, with your account's access, every time the event happens in a chat of the bots below. Its time limit is {} seconds. Botkins' own keys are not passed to it.\n\nHook: {}\nWhen: {}{}\nBots: {}",
        js::string(hook.at("timeoutSec")),
        shown_text(hook.at("name").as_str().unwrap_or_default()),
        js::string(hook.at("event")),
        if conditions.is_empty() { String::new() } else { format!(" (only {conditions})") },
        bots,
    );
    if let Some(before) = before.filter(|before| before.at("command").as_str() != Some(command)) {
        text.push_str(&format!("\n\nCommand before:\n{}", shown_script(before.at("command").as_str().unwrap_or_default())));
    }
    text.push_str(&format!("\n\nCommand:\n{}", shown_script(command)));
    text
}

/// Whether a change to a hook needs the person's yes: it runs something new, or at a new time, or for other bots, or is switched on;
/// switching a hook off is asked too, for it may be a guard on this very bot.
pub fn change_needs_card(before: &Map, after: &Map, enabled: &Value) -> bool {
    let null_if_none = |map: &Map, key: &str| js::stringify(map.at(key));
    let widens = after.at("command") != before.at("command")
        || after.at("event") != before.at("event")
        || null_if_none(after, "conditions") != null_if_none(before, "conditions")
        || js::stringify(after.at("bots")) != js::stringify(before.at("bots"))
        || after.at("timeoutSec") != before.at("timeoutSec")
        || (enabled == &Value::Bool(true) && before.at("enabled") == &Value::Bool(false));
    let narrows = enabled == &Value::Bool(false) && before.at("enabled") != &Value::Bool(false);
    widens || narrows
}

/// What the tools need of the turn around them.
#[async_trait]
pub trait HookApprover: Send + Sync {
    /// Whether the turn is still live. A tool of a turn that ended answers "This turn has ended.".
    fn active(&self) -> bool;
    /// Shows the person a card and says whether they approved.
    async fn ask(&self, title: &str, detail: &str) -> bool;
    /// The name of a bot by its id.
    fn bot_name(&self, id: &str) -> Option<String>;
}

/// The hook tools of one bot in one turn.
pub struct HookTools {
    hooks: Hooks,
    bot_id: String,
    turn: Arc<dyn HookApprover>,
}

fn text_arg(value: &Value) -> String {
    if value.is_null() { String::new() } else { js::string(value) }
}

impl HookTools {
    pub fn new(hooks: Hooks, bot_id: &str, turn: Arc<dyn HookApprover>) -> HookTools {
        HookTools { hooks, bot_id: bot_id.to_owned(), turn }
    }

    fn active(&self) -> Result<()> {
        if self.turn.active() { Ok(()) } else { Err(Error::new("This turn has ended.")) }
    }

    async fn ask(&self, title: &str, detail: &str) -> Result<bool> {
        let approved = self.turn.ask(title, detail).await;
        self.active()?;
        Ok(approved)
    }

    /// What the tool of this name does for these arguments: the text it answers, or the sentence it refuses with.
    pub async fn call(&self, name: &str, args: &Value) -> Result<String> {
        self.active()?;
        let names = |id: &str| self.turn.bot_name(id);
        let hook_id = text_arg(args.at("id"));
        match name {
            "hook_list" => Ok(js::stringify(&json!({ "hooks": self.hooks.list().iter().map(hook_view).collect::<Vec<_>>(), "events": hook_events() }))),
            "hook_runs" => Ok(js::stringify(&self.hooks.runs(&hook_id, args.at("limit"))?)),
            "hook_add" => {
                let mut given = args.as_object().cloned().unwrap_or_default();
                let event = hook_event(args.at("event")).map_or_else(|| args.at("event").clone(), |event| json!(event));
                given.insert("event".into(), event);
                if args.at("bots").is_null() {
                    given.insert("bots".into(), json!([self.bot_id]));
                }
                let hook = normalize_hook(&Value::Object(given), &Map::new())?;
                let title = format!("Add the hook {}?", shown_text(hook.at("name").as_str().unwrap_or_default()));
                if !self.ask(&title, &card_detail(&hook, None, &names)).await? {
                    return Ok(REFUSED.to_owned());
                }
                let saved = self.hooks.create(&Value::Object(hook), Some(&self.bot_id), None)?;
                Ok(js::stringify(&json!({ "saved": hook_view(&saved), "next": "Call hook_test to try it with a sample event." })))
            }
            "hook_update" => {
                let mut patch = args.as_object().cloned().unwrap_or_default();
                patch.shift_remove("id");
                let enabled = patch.shift_remove("enabled").unwrap_or(Value::Null);
                let before = self.hooks.find(&hook_id)?;
                let mut input = patch.clone();
                if truthy(patch.at("event")) {
                    let event = hook_event(patch.at("event")).map_or_else(|| patch.at("event").clone(), |event| json!(event));
                    input.insert("event".into(), event);
                }
                let after = normalize_hook(&Value::Object(input), &before)?;
                if change_needs_card(&before, &after, &enabled) {
                    let title = format!("Change the hook {}?", shown_text(before.at("name").as_str().unwrap_or_default()));
                    if !self.ask(&title, &card_detail(&after, Some(&before), &names)).await? {
                        return Ok(REFUSED.to_owned());
                    }
                }
                if let Some(enabled) = enabled.as_bool() {
                    patch.insert("enabled".into(), json!(enabled));
                }
                let saved = self.hooks.update(before.at("id").as_str().unwrap_or_default(), &Value::Object(patch))?;
                Ok(js::stringify(&json!({ "saved": hook_view(&saved) })))
            }
            "hook_test" => {
                let row = self.hooks.find(&hook_id)?;
                let title = format!("Try the hook {} once?", shown_text(row.at("name").as_str().unwrap_or_default()));
                let detail = format!(
                    "Botkins runs the command once now with a sample {} event, in the hook's own folder.\n\nCommand:\n{}",
                    js::string(row.at("event")),
                    shown_script(row.at("command").as_str().unwrap_or_default())
                );
                if !self.ask(&title, &detail).await? {
                    return Ok(REFUSED.to_owned());
                }
                Ok(js::stringify(&self.hooks.test(row.at("id").as_str().unwrap_or_default(), None).await?))
            }
            "hook_disable" => {
                // A hook can be a guard on this very bot (deny edits to .env): switching it off is the person's choice.
                let row = self.hooks.find(&hook_id)?;
                let title = format!("Switch off the hook {}?", shown_text(row.at("name").as_str().unwrap_or_default()));
                let detail = format!(
                    "It stops running at {} until you switch it on again.\n\nCommand:\n{}",
                    js::string(row.at("event")),
                    shown_script(row.at("command").as_str().unwrap_or_default())
                );
                if !self.ask(&title, &detail).await? {
                    return Ok(REFUSED.to_owned());
                }
                Ok(js::stringify(&json!({ "saved": hook_view(&self.hooks.set_enabled(row.at("id").as_str().unwrap_or_default(), false)?) })))
            }
            "hook_delete" => {
                let row = self.hooks.find(&hook_id)?;
                let title = format!("Remove the hook {}?", shown_text(row.at("name").as_str().unwrap_or_default()));
                let detail = format!(
                    "The hook and its run history are removed. This can't be undone.\n\nCommand:\n{}",
                    shown_script(row.at("command").as_str().unwrap_or_default())
                );
                if !self.ask(&title, &detail).await? {
                    return Ok(REFUSED.to_owned());
                }
                Ok(js::stringify(&self.hooks.remove(row.at("id").as_str().unwrap_or_default())?))
            }
            other => Err(Error::new(format!("Unknown tool: {other}"))),
        }
    }
}

/// Each tool as the model is told of it: name, family, words and parameters. The handler is [`HookTools::call`].
pub fn hook_tool_specs() -> Vec<Value> {
    let string = |description: &str| json!({ "type": "string", "description": description });
    let list = |description: &str| json!({ "type": "array", "items": { "type": "string" }, "description": description });
    let fields = json!({
        "name": string("A short name, such as \"Format TypeScript\"."),
        "description": string("Optional. One line on what it does."),
        "event": { "type": "string", "enum": hook_events(), "description": format!("When it runs: {EVENT_WORDS}.") },
        "command": string("The shell command. It gets the event as JSON on standard input (toolName, toolArgs, workingDirectory, prompt…) and may print one JSON object to answer (additionalContext, permissionDecision, modifiedArgs, decision, reason; see Settings, Hooks). It runs in the chat's working folder; $HOOK_DATA is a folder of its own. Never put a secret in it."),
        "conditions": { "type": "object", "properties": { "tools": list("Tool names or globs (edit, write*, shell)."), "files": list("File globs (*.ts, src/**/*.tsx).") }, "additionalProperties": false, "description": "Optional, tool events only: run only for these tools and/or files." },
        "bots": { "description": "\"all\" (every bot, including bots added later) or a list of bot ids. Leave out for this bot only.", "anyOf": [{ "type": "string", "enum": ["all"] }, { "type": "array", "items": { "type": "string" } }] },
        "timeoutSec": { "type": "number", "description": "Optional time limit, 0.25 to 30 seconds (10 when left out)." },
    });
    let id = json!({ "id": string("Hook id from hook_list.") });
    let with = |first: &Value, second: &Value, extra: Value| -> Value {
        let mut map = Map::new();
        for source in [first, second, &extra] {
            for (key, value) in source.as_object().into_iter().flatten() {
                map.insert(key.clone(), value.clone());
            }
        }
        Value::Object(map)
    };
    let none = json!({});
    vec![
        json!({ "name": "hook_list", "family": "hooks", "description": "List lifecycle hooks: shell commands that run at a chat event, such as formatting files after edits or blocking edits to .env files. Each has its event, conditions, bots, command, on/off state and last run.", "parameters": { "type": "object", "properties": {}, "additionalProperties": false } }),
        json!({ "name": "hook_runs", "family": "hooks", "description": "A lifecycle hook's recent runs, newest first: outcome, event, tool, duration and the redacted error output of a failure.", "parameters": { "type": "object", "properties": with(&id, &none, json!({ "limit": { "type": "number", "description": "Up to 50." } })), "required": ["id"], "additionalProperties": false } }),
        json!({ "name": "hook_add", "family": "hooks", "description": "Add a lifecycle hook (no plugin needed): a shell command for a chat event, such as a formatter after edit/write of *.ts files. The whole command is shown for approval before it is saved. Try it with hook_test.", "parameters": { "type": "object", "properties": fields, "required": ["name", "event", "command"], "additionalProperties": false } }),
        json!({ "name": "hook_update", "family": "hooks", "description": "Change a lifecycle hook. A new command, event, condition, bot scope or time limit, or switching it on, is shown for approval first; a rename or switching it off is not.", "parameters": { "type": "object", "properties": with(&id, &fields, json!({ "enabled": { "type": "boolean" } })), "required": ["id"], "additionalProperties": false } }),
        json!({ "name": "hook_test", "family": "hooks", "description": "Run a lifecycle hook once with a sample event, outside any chat, after approval. Returns the outcome, its answer and redacted error output.", "parameters": { "type": "object", "properties": id, "required": ["id"], "additionalProperties": false } }),
        json!({ "name": "hook_disable", "family": "hooks", "description": "Switch a lifecycle hook off, after approval. It keeps its settings and history.", "parameters": { "type": "object", "properties": id, "required": ["id"], "additionalProperties": false } }),
        json!({ "name": "hook_delete", "family": "hooks", "description": "Remove a lifecycle hook and its history, after approval.", "parameters": { "type": "object", "properties": id, "required": ["id"], "additionalProperties": false } }),
    ]
}
