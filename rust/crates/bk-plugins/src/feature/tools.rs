//! The tools that a bot has for plugins, standalone hooks and script commands (`plugin-tools.mjs`, `hook-tools.mjs`, and
//! `scriptCommandTools` of `script-commands.mjs`).
//!
//! A bot may suggest a change; only the person decides, on a card that shows everything that would run.

use std::{sync::Arc, time::Duration};

use async_trait::async_trait;
use bk_base::{Error, Json, Map, Result, Value, js, json};
use bk_core::{Answer, Asking, Tool, ToolSource, Turn, Use, Workspace};
use bk_state::{Chat, Docs, Run, State};

use super::{Core, services::Integrations};
use crate::{
    card::{CardOptions, plugin_card, shown_cut},
    hook_tools::{HookApprover, HookTools, hook_tool_specs},
    plugins::Verify,
    script_commands::{SCRIPT_LENGTH, clean_script_command, match_script_command, shown_script},
    shown::shown_text,
};

/// A plugin that the card cannot show whole is not asked about in a chat: a yes must be for all of it.
const TOO_LARGE: &str = "This plugin is too large to look at in a chat. Make this change in Settings, Marketplace, Plugins, or with `botkins plugins` on the command line, where all of it is shown.";
const REFUSED: &str = "The person declined.";
/// How long the person has to fill in the settings of a plugin.
const SETTINGS_WAIT: Duration = Duration::from_millis(300_000);

/// What decides whether a turn is given these tools.
struct Facts {
    helper: bool,
    scheduled: bool,
    panel: bool,
    task: bool,
    workflow: bool,
    reaction: bool,
    proactive_check: bool,
    unattended: bool,
    member: bool,
    plugins: bool,
}

fn facts(ws: &Workspace, turn: &Turn) -> Option<Facts> {
    let state = ws.read();
    let access = turn.see(&state, |chat| ws.people(&state).access(chat, &turn.sender));
    let helper = turn.see(&state, |chat| chat.extra.truthy("helper"));
    let temporary = turn.see(&state, |chat| chat.extra.truthy("temporary"));
    let run = |run: &Run| Facts {
        helper,
        scheduled: !run.extra.at("scheduleId").is_null(),
        panel: run.panel_id.as_deref().is_some_and(|id| !id.is_empty()),
        task: run.task_id.as_deref().is_some_and(|id| !id.is_empty()),
        workflow: run.workflow_run_id.as_deref().is_some_and(|id| !id.is_empty()),
        reaction: run.extra.truthy("reaction"),
        proactive_check: run.extra.at("recovery").truthy("proactiveCheck"),
        unattended: turn.child_id.is_some() || temporary,
        member: access.member,
        plugins: access.plugins,
    };
    turn.run(&state, run)
}

/// The turn is still the one that the person is waiting on.
fn active(ws: &Workspace, turn: &Turn) -> Result<()> {
    if !turn.is_live() || ws.is_closing() { Err(Error::new("This turn has ended.")) } else { Ok(()) }
}

/// The plugin tools: search the marketplaces, and propose a change.
pub(crate) struct PluginTools(pub(crate) Arc<Core>);

impl ToolSource for PluginTools {
    fn tools(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Vec<Tool> {
        let Some(facts) = facts(ws, turn) else { return Vec::new() };
        if facts.helper || facts.scheduled || facts.panel || facts.task || facts.workflow || !facts.plugins {
            return Vec::new();
        }
        let string = json!({"type": "string"});
        let core = self.0.clone();
        let search = Tool::new(
            "search_plugins",
            "Search the computer's plugin marketplaces by name or purpose. Use propose_plugin for a change.",
            json!({"type": "object", "properties": {"query": string}, "required": ["query"], "additionalProperties": false}),
            move |used: Use| {
                let core = core.clone();
                async move {
                    active(&used.ws, &used.turn)?;
                    let mut query = Map::new();
                    if let Some(text) = used.args.get("query") {
                        query.insert("query".into(), text.clone());
                    }
                    let found = core.plugins.browse(&Value::Object(query)).await?;
                    let rows: Vec<Value> = found
                        .list("plugins")
                        .iter()
                        .take(20)
                        .map(|row| json!({"id": row.at("id"), "name": row.at("name"), "description": row.at("description"), "installed": row.at("installed")}))
                        .collect();
                    Ok(Answer::Text(js::stringify(&Value::Array(rows))))
                }
            },
        )
        .family("plugins");
        let core = self.0.clone();
        let propose = Tool::new(
            "propose_plugin",
            "Propose a marketplace plugin change for the person to review. An install applies to this bot. Configure opens private fields for the person. Never include credentials in tool arguments.",
            json!({
                "type": "object",
                "properties": {"id": string, "action": {"type": "string", "enum": ["install", "configure", "enable", "disable", "update", "uninstall"]}},
                "required": ["id", "action"],
                "additionalProperties": false,
            }),
            move |used: Use| {
                let core = core.clone();
                async move { propose_plugin(&core, used).await.map(Answer::Text) }
            },
        )
        .family("plugins");
        vec![search, propose]
    }
}

const ACTIONS: [&str; 6] = ["install", "configure", "enable", "disable", "update", "uninstall"];

async fn propose_plugin(core: &Core, used: Use) -> Result<String> {
    let Use { ws, turn, args, cancel, .. } = used;
    active(&ws, &turn)?;
    let id = args.at("id").clone();
    let action = args.at("action").clone();
    let action_name = match action.as_str().filter(|name| ACTIONS.contains(name)) {
        Some(name) => name.to_owned(),
        None => return Err(Error::new("Choose a plugin action.")),
    };
    let plugins = core.plugins.clone();
    let existing = plugins.list().into_iter().find(|row| row.at("id") == &id);
    if action_name != "install" && existing.is_none() {
        return Err(Error::new("This plugin is not installed."));
    }
    let card = if action_name == "install" || action_name == "update" { plugins.preview(&id).await? } else { existing.clone().unwrap_or(Value::Null) };
    let generation = plugins.generation();
    let still_current: Verify = {
        let (ws, turn, plugins) = (ws.clone(), turn.clone(), plugins.clone());
        Arc::new(move || {
            active(&ws, &turn)?;
            if generation != plugins.generation() {
                return Err(Error::new("The plugins changed while this request was open. Review the change again."));
            }
            Ok(())
        })
    };
    let bot = turn.speaking();
    let bots = {
        let state = ws.read();
        let name_of = |id: &str| state.bot(id).map_or_else(|| id.to_owned(), |bot| bot.name.clone());
        if action_name == "install" {
            name_of(&bot)
        } else {
            let held = existing.as_ref().map(|row| row.at("bots")).unwrap_or(&Value::Null);
            if held.as_str() == Some("all") {
                "All bots".to_owned()
            } else {
                held.as_array().into_iter().flatten().map(|id| id.as_str().map_or_else(|| js::string(id), name_of)).collect::<Vec<_>>().join(", ")
            }
        }
    };
    let bots = Value::String(bots);
    let shown = plugin_card(Some(&card), CardOptions { bots: Some(&bots), action: Some(&action), id: Some(&id) });
    if !shown.whole {
        core.extras().plugin_note(&turn.chat_id, TOO_LARGE);
        return Ok(TOO_LARGE.to_owned());
    }
    let detail = shown.lines.join("\n");
    // Text from the plugin that goes outside the card is made safe and bounded. A key that sends a value back stays exact; only what is shown is changed.
    let name = shown_cut(if bk_base::json::truthy(card.at("name")) { card.at("name") } else { &id }, 80, false);
    let asking = |view: Map, timeout: Option<Duration>| Asking {
        chat: turn.chat_id.clone(),
        bot: bot.clone(),
        turn: Some(turn.clone()),
        view,
        timeout,
        cancel: cancel.clone(),
        ..Asking::default()
    };
    let mut view = Map::new();
    for (key, value) in [
        ("kind", json!("permission")),
        ("title", json!("Allow plugin change?")),
        ("preview", json!(format!("{action_name} · {name}"))),
        ("detail", json!(detail)),
    ] {
        view.insert(key.into(), value);
    }
    let decision = ws.asks.approval(&ws, asking(view, None)).await;
    still_current()?;
    if decision.text("action") != Some("approve") {
        return Ok(REFUSED.to_owned());
    }
    let mut values = Map::new();
    if action_name == "configure" || action_name == "install" {
        let configure = action_name == "configure";
        let fields: Vec<&Value> =
            card.list("config").iter().filter(|field| configure || (bk_base::json::truthy(field.at("required")) && field.at("default").is_null())).collect();
        for batch in fields.chunks(8) {
            let rows: Vec<Value> = batch
                .iter()
                .map(|field| {
                    let label = if field.at("label").is_null() { field.at("key") } else { field.at("label") };
                    json!({
                        "key": field.at("key"),
                        "label": shown_cut(label, 120, true),
                        "kind": if bk_base::json::truthy(field.at("secret")) { "secret" } else { "text" },
                        "optional": configure || !bk_base::json::truthy(field.at("required")),
                    })
                })
                .collect();
            let mut view = Map::new();
            view.insert("kind".into(), json!("secure"));
            view.insert("title".into(), json!(format!("Configure {name}")));
            view.insert("detail".into(), json!(format!("Save these settings for {name} on this computer. The plugin can use them when it runs.")));
            view.insert("fields".into(), Value::Array(rows));
            let answer = ws.asks.request(&ws, asking(view, Some(SETTINGS_WAIT))).await;
            still_current()?;
            if answer.text("action") != Some("accept") {
                return Ok("The person dismissed plugin configuration.".to_owned());
            }
            if let Some(content) = answer.object("content") {
                values.extend(content.clone());
            }
        }
    }
    still_current()?;
    let verify = Some(&still_current);
    let values = Value::Object(values);
    match action_name.as_str() {
        "install" => {
            plugins.install(&id, &json!({"bots": [bot], "config": values, "revision": card.at("revision")}), verify).await?;
        }
        "configure" => plugins.configure(&id, &values, verify).await?,
        "update" => {
            plugins.update(&id, &json!({"revision": card.at("revision")}), verify).await?;
        }
        "uninstall" => plugins.uninstall(&id, verify).await?,
        // A yes to switch on is for the revision that the card showed: a plugin that changed since is refused by the app.
        other => {
            let enable = other == "enable";
            let options = if enable { json!({"revision": card.at("revision")}) } else { Value::Null };
            plugins.set_enabled(&id, &Value::Bool(enable), &options, verify).await?;
        }
    }
    Ok("Plugin change saved.".to_owned())
}

/// What the hook tools need of the turn: whether it still runs, and a card for the person.
struct TurnApprover {
    ws: Arc<Workspace>,
    turn: Arc<Turn>,
    bot: String,
}

#[async_trait]
impl HookApprover for TurnApprover {
    fn active(&self) -> bool {
        active(&self.ws, &self.turn).is_ok()
    }

    async fn ask(&self, title: &str, detail: &str) -> bool {
        let mut view = Map::new();
        for (key, value) in [("kind", json!("permission")), ("review", json!(true)), ("title", json!(title)), ("detail", json!(detail))] {
            view.insert(key.into(), value);
        }
        let asking = Asking {
            chat: self.turn.chat_id.clone(),
            bot: self.bot.clone(),
            turn: Some(self.turn.clone()),
            view,
            cancel: self.turn.cancel.clone(),
            ..Asking::default()
        };
        let decision = self.ws.asks.approval(&self.ws, asking).await;
        decision.text("action") == Some("approve")
    }

    fn bot_name(&self, id: &str) -> Option<String> {
        self.ws.read().bot(id).map(|bot| bot.name.clone())
    }
}

/// The tools for standalone hooks: a person asks in plain words, and the bot proposes the hook. Owner only; never in a turn nobody watches.
pub(crate) struct HookToolSource(pub(crate) Arc<Core>);

impl ToolSource for HookToolSource {
    fn tools(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Vec<Tool> {
        let Some(facts) = facts(ws, turn) else { return Vec::new() };
        if facts.member
            || facts.helper
            || facts.scheduled
            || facts.panel
            || facts.task
            || facts.reaction
            || facts.workflow
            || facts.proactive_check
            || facts.unattended
        {
            return Vec::new();
        }
        hook_tool_specs()
            .into_iter()
            .map(|spec| {
                let name = spec.text("name").unwrap_or_default().to_owned();
                let core = self.0.clone();
                let handler_name = name.clone();
                Tool::new(name, spec.text("description").unwrap_or_default(), spec.at("parameters").clone(), move |used: Use| {
                    let (core, name) = (core.clone(), handler_name.clone());
                    async move {
                        let bot = used.turn.speaking();
                        let approver = Arc::new(TurnApprover { ws: used.ws.clone(), turn: used.turn.clone(), bot: bot.clone() });
                        HookTools::new(core.hooks.clone(), &bot, approver).call(&name, &used.args).await.map(Answer::Text)
                    }
                })
                .family("hooks")
            })
            .collect()
    }
}

/// The lines that say what is already set up to type the script command `name`: each routine and chat schedule whose prompt is `/name …`,
/// and each task that is (`whatRuns`).
pub(crate) fn what_runs(core: &Core, ws: &Workspace, state: &State, name: &str) -> Vec<String> {
    let invokes = |text: &Value| match_script_command(&if text.is_null() { String::new() } else { js::string(text) }).is_some_and(|typed| typed.name == name);
    let cut = |text: &Value| shown_text(js::head(&js::string(text), 200));
    let mut lines = Vec::new();
    let extras = core.extras();
    let entries = |wanted: bool| {
        state
            .chats()
            .iter()
            .flat_map(move |chat: &Chat| {
                chat.schedules.iter().flatten().map(move |entry| (chat, entry)).filter(move |(_, entry)| entry.truthy("routine") == wanted)
            })
            .collect::<Vec<_>>()
    };
    for (chat, entry) in entries(true) {
        if !entry.truthy("script") && invokes(entry.at("prompt")) {
            let cadence = extras.routine_cadence(ws, &chat.id, entry);
            let paused = if entry.at("enabled") == &Value::Bool(false) { " (paused)" } else { "" };
            lines.push(format!("Routine {}, {}{}: {}", shown_text(&js::string(entry.at("name"))), shown_text(&cadence), paused, cut(entry.at("prompt"))));
        }
    }
    for (chat, entry) in entries(false) {
        if invokes(entry.at("prompt")) {
            let title = chat.title.as_deref().unwrap_or_default();
            lines.push(format!(
                "A schedule in the chat {}: {}{}",
                shown_text(title),
                cut(entry.at("prompt")),
                if entry.truthy("recurring") { ", repeating" } else { ", once" }
            ));
        }
    }
    for task in state.docs(Docs::Tasks) {
        let status = task.at("status");
        let open = !matches!(status.as_str(), Some("done" | "archived"));
        let body = task.text("body").map(js::trim).filter(|body| !body.is_empty());
        let text = body.map_or_else(|| task.at("title").clone(), |body| json!(body));
        if open && invokes(&text) {
            lines.push(format!("Task {} ({})", shown_text(&js::string(task.at("title"))), js::string(status)));
        }
    }
    lines
}

/// The tools that let a bot see and propose script commands. A bot never writes one itself: the card shows the command's name, what it is
/// for and the whole script, and a yes writes it. Only in a turn that the owner is there for.
pub(crate) struct ScriptTools(pub(crate) Arc<Core>);

impl ScriptTools {
    fn integrations(ws: &Workspace) -> Result<Arc<dyn Integrations>> {
        ws.get::<dyn Integrations>().ok_or_else(super::services::unsupported)
    }
}

impl ToolSource for ScriptTools {
    fn tools(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Vec<Tool> {
        let Some(facts) = facts(ws, turn) else { return Vec::new() };
        if facts.member || facts.helper || facts.scheduled || facts.panel || facts.task || facts.reaction || facts.proactive_check {
            return Vec::new();
        }
        let string = json!({"type": "string"});
        let described = |description: &str| json!({"type": "string", "description": description});
        let list = Tool::new(
            "script_command_list",
            "List the script commands on this computer: slash commands that run a script with no model. Each has its name, what it is for, whether it is on, and its script.",
            json!({"type": "object", "properties": {}, "additionalProperties": false}),
            |used: Use| async move {
                active(&used.ws, &used.turn)?;
                let integrations = ScriptTools::integrations(&used.ws)?;
                let mut out = Vec::new();
                for item in integrations.script_commands().iter().take(40) {
                    let mut row = Map::new();
                    for key in ["name", "description", "enabled"] {
                        if let Some(value) = item.get(key) {
                            row.insert(key.into(), value.clone());
                        }
                    }
                    if bk_base::json::truthy(item.at("unavailable")) {
                        row.insert("unavailable".into(), item.at("unavailable").clone());
                    } else {
                        let saved = integrations.read_script_command(item.at("name"))?;
                        if let Some(script) = saved.get("script") {
                            row.insert("script".into(), script.clone());
                        }
                    }
                    out.push(Value::Object(row));
                }
                Ok(Answer::Text(js::stringify(&Value::Array(out))))
            },
        )
        .family("scriptCommands");
        let core = self.0.clone();
        let create = Tool::new(
            "script_command_create",
            "Propose a script command: a slash command that runs a script on this computer with no model, for a workflow that repeats. The person is shown the command's name and the whole script and decides; nothing is saved until they approve. With their approvals set to Approve all it is saved at once. \
             The script is a shell script (PowerShell on Windows) that runs in the chat's project folder, or in your own folder. The words typed after the command's name are in $BOTKINS_ARGS and on standard input. Print what the person should see. \
             Give a name that is not a command already (lowercase letters, numbers and dashes). Using the name of an existing script command proposes a change to it. Never put a secret in the script. \
             For a script that runs on a schedule, use routine_create with `script` (and followUp when you should write the result) instead; a routine or task whose instructions are /name words also runs this command with no model.",
            json!({
                "type": "object",
                "properties": {
                    "name": described("The command's name, such as deploy-preview (typed as /deploy-preview)."),
                    "description": described("One line that says what the command does, shown in the / menu."),
                    "script": described(&format!("The whole script (up to {} characters).", js::grouped(SCRIPT_LENGTH as f64))),
                    "hint": described("Optional. What to type after the name, shown in the / menu, such as \"<now|at> <message>\"."),
                    "options": {
                        "type": "array",
                        "description": "Optional. Subcommands the / menu suggests after the name (up to 30, nesting up to 3 levels). Leave out on a change to keep the ones it has; [] removes them.",
                        "items": {"type": "object", "properties": {"name": string, "description": string, "hint": string, "options": {"type": "array", "items": {"type": "object"}}}, "required": ["name"]},
                    },
                },
                "required": ["name", "description", "script"],
                "additionalProperties": false,
            }),
            move |used: Use| {
                let core = core.clone();
                async move { propose_script(&core, used).await.map(Answer::Text) }
            },
        )
        .family("scriptCommands");
        vec![list, create]
    }
}

async fn propose_script(core: &Core, used: Use) -> Result<String> {
    let Use { ws, turn, args, .. } = used;
    active(&ws, &turn)?;
    let integrations = ScriptTools::integrations(&ws)?;
    let asked = if args.is_null() { json!({}) } else { args };
    let named = clean_script_command(&asked)?.at("name").as_str().unwrap_or_default().to_owned();
    let existing = integrations.script_commands().into_iter().find(|item| item.text("name") == Some(&named));
    // A change that names neither keeps the "/" menu words the command has.
    let fields = match &existing {
        Some(existing) if asked.at("hint").is_null() && asked.at("options").is_null() => {
            let mut kept = asked.as_object().cloned().unwrap_or_default();
            for key in ["hint", "options"] {
                match existing.get(key) {
                    Some(value) => kept.insert(key.into(), value.clone()),
                    None => kept.shift_remove(key),
                };
            }
            clean_script_command(&Value::Object(kept))?
        }
        _ => clean_script_command(&asked)?,
    };
    let name = fields.text("name").unwrap_or_default().to_owned();
    // A name that another skill has is not taken over.
    if existing.is_none() && integrations.skills().iter().any(|skill| skill.text("name") == Some(&name)) {
        return Err(Error::new(format!("A skill named {name} already exists. Choose another name.")));
    }
    // A name that a model provider's own command has is refused before the person is asked.
    core.extras().assert_script_name(&ws, &name, existing.as_ref().and_then(|item| item.text("name"))).await?;
    active(&ws, &turn)?;
    let running = what_runs(core, &ws, &ws.read(), &name);
    let mut detail = format!(
        "This script runs on this computer, with your account's access, each time you type /{name} in a chat. No model reads it or runs it. It has no time limit; Stop ends it.\n\n\
         Command: /{name}\nFor: {}\nRuns in: the chat's project folder, or the bot's own folder",
        shown_text(fields.text("description").unwrap_or_default())
    );
    if bk_base::json::truthy(fields.at("hint")) {
        detail.push_str(&format!("\nTyped as: /{name} {}", shown_text(&js::string(fields.at("hint")))));
    }
    if let Some(options) = fields.get("options").and_then(Value::as_array) {
        detail.push_str(&format!("\nSubcommands: {}", options.iter().map(|option| shown_text(&js::string(option.at("name")))).collect::<Vec<_>>().join(", ")));
    }
    // What is already set up to type it: saving the command arms each of these.
    if !running.is_empty() {
        detail.push_str(&format!(
            "\n\nAlso runs on (saving this makes each of these run the script):\n{}",
            running.iter().map(|line| format!("- {line}")).collect::<Vec<_>>().join("\n")
        ));
    }
    detail.push_str(&format!("\n\nScript:\n{}", shown_script(fields.text("script").unwrap_or_default())));
    let title = format!("{}{name}?", if existing.is_some() { "Change the script command /" } else { "Add the script command /" });
    let mut view = Map::new();
    // The script is only in the detail: it is read in the app, never answered from a notification, a card or a gadget.
    for (key, value) in [("kind", json!("permission")), ("review", json!(true)), ("title", json!(title)), ("detail", json!(detail))] {
        view.insert(key.into(), value);
    }
    let asking = Asking { chat: turn.chat_id.clone(), bot: turn.speaking(), turn: Some(turn.clone()), view, cancel: turn.cancel.clone(), ..Asking::default() };
    let decision = ws.asks.approval(&ws, asking).await;
    active(&ws, &turn)?;
    if decision.text("action") != Some("approve") {
        return Ok(REFUSED.to_owned());
    }
    let mut save = fields.as_object().cloned().unwrap_or_default();
    if let Some(existing) = &existing {
        save.insert("original".into(), existing.at("name").clone());
    }
    integrations.save_script_command(&Value::Object(save))?;
    Ok(format!("Saved. The person can now type /{name} in any chat."))
}
