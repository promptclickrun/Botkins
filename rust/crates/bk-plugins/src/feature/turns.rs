//! What the rest of the host asks of plugins, hooks, skills and script commands while a turn runs: the traits of `bk_core::features` and
//! `bk_teamwork::port` (what `workspace.mjs` does with `ws.plugins`, `ws.hooks` and `ws.integrations` in `openSession`, `runTypedScript` and the turn's start).

use std::{
    path::PathBuf,
    sync::{Arc, LazyLock},
};

use async_trait::async_trait;
use bk_base::{Json, JsonMut, Map, Result, Value, js, json, now_ms, time};
use bk_core::{BoxFuture, Plugins as PluginsPort, Scripts, Skills, Turn, Workspace, rules};
use bk_state::{Bot, Chat, Message, State};
use bk_teamwork::port::{Hooks as HooksPort, Profile};
use regex::Regex;

use super::{
    Core, PluginFeature,
    services::{Integrations, ScriptOptions, ScriptRunner, unsupported},
};
use crate::{
    hooks::{HookHandlers, authorized_hooks, combine_hooks},
    plugins::SessionOptions,
    runtime::Prompt,
    script_commands::{is_reserved, match_script_command, script_choice, script_reply, scrubbed_environment},
    skill_format::WS,
};

/// The subagent's own type, as a plugin's hook is told of it (`SUBAGENT_TYPE` of `subagents.mjs`).
const SUBAGENT_TYPE: &str = "botkins-subagent";
/// Hook events that a child doesn't run itself: its parent's turn runs them for it.
const PARENT_ONLY_HOOKS: [&str; 4] = ["onSessionStart", "onSessionEnd", "onSubagentStart", "onSubagentStop"];
/// The most that a script's reply keeps.
const REPLY_LIMIT: usize = 128_000;

/// What a turn keeps of its plugins: the hooks and the commands that its session was opened with, and who may still use them.
pub struct TurnPlugins {
    /// The bot the session is for.
    pub bot: String,
    /// The plugins (`{ id, revision }`) whose hooks and tools the session has.
    pub ids: Value,
    /// Whether any plugin gave this session something: only then can a check be made that they are still allowed.
    pub guarded: bool,
    /// Each tool of a plugin's, by its key in the runtime → `{ pluginId, name }`.
    pub server_origins: Map,
    /// Each tool's key → the token that its catalog entry had when the session opened (null when it had none).
    pub server_tokens: Map,
    /// The commands of the plugins, by the lower case of their name.
    pub commands: Vec<(String, Prompt)>,
    /// The profiles that a subagent may take on, by the lower case of their name.
    pub agents: Vec<(String, Prompt)>,
    /// Whether nobody is there to type a command that only a person starts.
    pub unattended: bool,
    /// Whether the harness got skills only, so its commands are not offered.
    pub sources_only: bool,
    hooks: Option<Arc<dyn HookHandlers>>,
    plugins: crate::plugins::Plugins,
}

impl TurnPlugins {
    /// Whether every one of the plugins may still run for the bot, as the revision that gave the session its hooks.
    pub fn authorized(&self) -> bool {
        self.guarded && self.plugins.authorizes(&self.bot, &self.ids)
    }
}

/// Wraps a turn's hooks for a subagent child: what is told says which child it is, and it runs no session or subagent hooks.
struct ChildHooks {
    inner: Arc<dyn HookHandlers>,
    agent_id: String,
}

#[async_trait]
impl HookHandlers for ChildHooks {
    fn names(&self) -> Vec<String> {
        self.inner.names().into_iter().filter(|name| !PARENT_ONLY_HOOKS.contains(&name.as_str())).collect()
    }

    async fn call(&self, name: &str, input: &Value) -> Option<Value> {
        if PARENT_ONLY_HOOKS.contains(&name) {
            return None;
        }
        let mut told = input.as_object().cloned().unwrap_or_default();
        told.insert("agentId".into(), json!(self.agent_id));
        told.insert("agentType".into(), json!(SUBAGENT_TYPE));
        self.inner.call(name, &Value::Object(told)).await
    }
}

/// The generation of plugins and hooks together: what a session that was opened earlier has to be opened again for.
pub(super) fn revision(core: &Core) -> String {
    match core.hooks.generation() {
        0 => core.plugins.generation().to_string(),
        hooks => format!("{}:{hooks}", core.plugins.generation()),
    }
}

fn plugin_session(core: &Core, ws: &Arc<Workspace>, turn: &Arc<Turn>, bot: &str, full: bool) -> Result<bk_core::PluginSession> {
    let (helper, subagent, unattended, chain) = {
        let state = ws.read();
        let (helper, subagent, chat_unattended) = turn.see(&state, |chat| {
            let own = |key: &str| chat.extra.truthy(key);
            let helper = own("helper");
            let subagent = own("subagent");
            let busy = helper || subagent || chat.panel_id.is_some() || chat.task_id.is_some() || chat.workflow_id.is_some() || own("scheduleId");
            (helper, subagent, busy)
        });
        let (run_unattended, chain) = turn
            .run(&state, |run| {
                let busy = !run.extra.at("scheduleId").is_null()
                    || run.task_id.is_some()
                    || run.panel_id.is_some()
                    || run.workflow_run_id.is_some()
                    || run.extra.truthy("proactive");
                let chain: Vec<String> = run.extra.at("hookChain").as_array().into_iter().flatten().filter_map(|id| id.as_str().map(str::to_owned)).collect();
                (busy, chain)
            })
            .unwrap_or_default();
        (helper, subagent, chat_unattended || run_unattended || turn.child_id.is_some(), chain)
    };
    let extras = core.extras();
    let harness = extras.harness(turn);
    let live = full && harness.plugins;
    let options = SessionOptions { skills_only: !live, live_oauth: live && harness.live_oauth, collect_prompts: live && harness.prompts && !helper };
    let opened = core.plugins.session(bot, &turn.chat_id, options)?;
    let mut spec = opened.session;
    // Saved script names are reserved, not every disabled skill: this index belongs to this turn.
    if let Some(prompts) = spec.prompts.as_mut().filter(|prompts| !prompts.commands.is_empty())
        && let Some(integrations) = ws.get::<dyn Integrations>()
    {
        for name in integrations.script_names() {
            let key = name.to_lowercase();
            prompts.commands.retain(|(known, _)| *known != key);
        }
    }
    let guarded = !spec.ids.is_empty() || !spec.directories.is_empty();
    let ids = Value::Array(spec.ids.clone());
    // The plugins' hooks, stopped for a plugin that is no longer allowed, and then the person's own: each run once at each point.
    let hooks = if live {
        let plugin_hooks: Arc<dyn HookHandlers> = {
            let (plugins, bot, ids) = (core.plugins.clone(), bot.to_owned(), ids.clone());
            authorized_hooks(Arc::new(spec.hooks.clone()), Arc::new(move || plugins.authorizes(&bot, &ids)))
        };
        let own = core.hooks.session(bot, &turn.chat_id, &chain).map(|session| Arc::new(session) as Arc<dyn HookHandlers>);
        let combined = combine_hooks(guarded.then_some(plugin_hooks), own);
        match (subagent, turn.child_id.clone().or_else(|| turn.see(&ws.read(), |chat| chat.extra.text("subagentId").map(str::to_owned)))) {
            (true, Some(agent_id)) => combined.map(|inner| Arc::new(ChildHooks { inner, agent_id }) as Arc<dyn HookHandlers>),
            _ => combined,
        }
    } else {
        None
    };
    let commands: Vec<(String, Prompt)> = spec.prompts.as_ref().map(|prompts| prompts.commands.clone()).unwrap_or_default();
    let agents: Vec<(String, Prompt)> =
        if helper || turn.child_id.is_some() { Vec::new() } else { spec.prompts.as_ref().map(|prompts| prompts.agents.clone()).unwrap_or_default() };
    let shown = commands
        .iter()
        .filter(|(_, command)| !(command.manual == Some(true) && unattended))
        .map(|(key, command)| {
            let mut row = json!({"key": key, "name": command.name, "description": command.description});
            if let Some(hint) = command.hint.as_deref().filter(|hint| !hint.is_empty()) {
                row["hint"] = json!(hint);
            }
            if command.manual == Some(true) {
                row["manual"] = json!(true);
            }
            row
        })
        .collect();
    let session = bk_core::PluginSession {
        directories: spec.directories.iter().map(|path| path.to_string_lossy().into_owned()).collect(),
        servers: if live { spec.mcp_servers.clone() } else { Map::new() },
        commands: shown,
        hooks: hooks.as_ref().map(|hooks| hooks.names()).unwrap_or_default(),
        revision: revision(core),
    };
    if !helper {
        turn.parts.put(Arc::new(TurnPlugins {
            bot: bot.to_owned(),
            ids,
            guarded,
            server_origins: spec.server_origins.clone(),
            server_tokens: opened.server_tokens.clone(),
            commands,
            agents,
            unattended,
            sources_only: !live,
            hooks,
            plugins: core.plugins.clone(),
        }));
    }
    Ok(session)
}

impl PluginsPort for PluginFeature {
    fn turn_started(&self, chat: &str) {
        self.core.plugins.turn_started(chat);
    }

    fn saved_tokens(&self, bot: &str, name: &str, url: &str) -> Vec<String> {
        self.core.plugins.saved_tokens(bot, &json!({ "server": name, "url": url }))
    }

    /// Without this a hook that sends a message runs again in the turn it starts, and again after that.
    fn hook_chain(&self, token: &str) -> Option<Vec<String>> {
        self.chain_of(token)
    }

    fn session(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, bot: &str, full: bool) -> BoxFuture<Result<bk_core::PluginSession>> {
        let (core, ws, turn, bot) = (self.core.clone(), ws.clone(), turn.clone(), bot.to_owned());
        Box::pin(async move {
            tokio::task::spawn_blocking(move || plugin_session(&core, &ws, &turn, &bot, full))
                .await
                .unwrap_or_else(|_| Err(bk_base::Error::system("a session ended without an answer")))
        })
    }

    fn allowed(&self, turn: &Arc<Turn>) -> bool {
        // (A turn with no plugin that gave it anything has nothing to deny.)
        turn.parts.get::<TurnPlugins>().is_none_or(|held| !held.guarded || held.authorized())
    }

    fn expand_command(&self, _ws: &Arc<Workspace>, turn: &Arc<Turn>, name: &str, args: &str) -> Result<String> {
        let unavailable = || bk_base::Error::new("This plugin command isn't available in this turn.");
        let held = turn.parts.get::<TurnPlugins>().ok_or_else(unavailable)?;
        let command = held.commands.iter().find(|(key, _)| key == name).map(|(_, command)| command).ok_or_else(unavailable)?;
        if held.sources_only || (command.manual == Some(true) && held.unattended) || !held.authorized() {
            return Err(unavailable());
        }
        crate::runtime::expand_plugin_command(&command.body, args)
    }

    fn hook(&self, _ws: &Arc<Workspace>, turn: &Arc<Turn>, name: &str, input: Value) -> BoxFuture<Result<Value>> {
        let hooks = turn.parts.get::<TurnPlugins>().and_then(|held| held.hooks.clone());
        let name = name.to_owned();
        Box::pin(async move {
            match hooks {
                Some(hooks) => Ok(hooks.call(&name, &input).await.unwrap_or(Value::Null)),
                None => Ok(Value::Null),
            }
        })
    }
}

impl HooksPort for PluginFeature {
    fn profiles(&self, turn: &Arc<Turn>) -> Vec<Profile> {
        turn.parts
            .get::<TurnPlugins>()
            .map(|held| {
                held.agents
                    .iter()
                    .map(|(_, agent)| Profile { name: agent.name.clone(), description: agent.description.clone(), body: agent.body.clone() })
                    .collect()
            })
            .unwrap_or_default()
    }

    fn authorized(&self, turn: &Arc<Turn>) -> bool {
        turn.parts.get::<TurnPlugins>().is_some_and(|held| held.authorized())
    }

    fn run(&self, turn: &Arc<Turn>, session: &str, name: &str, input: Value) -> BoxFuture<Option<Value>> {
        let hooks = turn.parts.get::<TurnPlugins>().and_then(|held| held.hooks.clone());
        let (session, name) = (session.to_owned(), name.to_owned());
        Box::pin(async move {
            let hooks = hooks?;
            let mut told = Map::new();
            told.insert("sessionId".into(), json!(session));
            told.insert("timestamp".into(), json!(time::iso(now_ms())));
            told.insert("workingDirectory".into(), json!(""));
            if let Some(input) = input.as_object() {
                told.extend(input.clone());
            }
            hooks.call(&name, &Value::Object(told)).await
        })
    }

    fn allows(&self, ws: &Arc<Workspace>, state: &State, turn: &Arc<Turn>, tool: &str) -> bool {
        matches!(ws.policy().of(ws, state, turn, &turn.speaking(), tool, None), "always" | "deferred")
    }

    fn runs_profiles(&self, selection: Option<&Value>) -> bool {
        self.core.extras().runs_profiles(selection)
    }

    fn turn_started(&self, chat: &str) {
        self.core.plugins.turn_started(chat);
    }

    fn family_off(&self, state: &State, bot: &str, family: &str) -> bool {
        state.key("toolPolicies").at(bot).at("families").at(family) == "off"
    }
}

impl Skills for PluginFeature {
    fn for_bot(&self, state: &State, bot: &Bot, member: bool) -> Value {
        match self.core.workspace().and_then(|ws| ws.get::<dyn Integrations>()) {
            Some(integrations) => integrations.skills_for(state, bot, member),
            None => json!({"directories": [], "disabled": []}),
        }
    }
}

/// The script command that a message asks for, as far as the message and the list of commands tell: `{ name, args }`, or nothing.
fn candidate(commands: &[Value], prompt: &str) -> Option<Value> {
    let typed = match_script_command(prompt)?;
    if is_reserved(&typed.name) || !commands.iter().any(|command| command.text("name") == Some(&typed.name) && command.truthy("enabled")) {
        return None;
    }
    Some(json!({"name": typed.name, "args": typed.args}))
}

pub(super) fn script_command_in(core: &Core, prompt: &str) -> Option<Value> {
    let commands = core.workspace()?.get::<dyn Integrations>()?.script_commands();
    if let Some(direct) = candidate(&commands, prompt) {
        return Some(direct);
    }
    static SCHEDULED: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!(r"(?is)^/(every|after)[{WS}]+(.*)$")).expect("a fixed pattern"));
    static NAMED: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!(r"(?:^|[{WS}])/([a-zA-Z0-9][a-zA-Z0-9-]{{0,63}})")).expect("a fixed pattern"));
    let scheduled = SCHEDULED.captures(js::trim(prompt))?;
    let (via, rest) = (scheduled[1].to_lowercase(), scheduled.get(2).map_or("", |rest| rest.as_str()));
    for found in NAMED.captures_iter(rest) {
        let (whole, name) = (found.get(0)?, found.get(1)?);
        // (The name ends at a space or at the end, as a lookahead in the JavaScript says.)
        if !rest[name.end()..].chars().next().is_none_or(|next| WS_CHAR.is_match(next.encode_utf8(&mut [0; 4]))) {
            continue;
        }
        let name = name.as_str().to_lowercase();
        if commands.iter().any(|command| command.text("name") == Some(&name)) && !is_reserved(&name) {
            return Some(json!({"name": name, "args": js::trim(&rest[whole.end()..]), "via": via}));
        }
    }
    None
}

static WS_CHAR: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!("^[{WS}]$")).expect("a fixed pattern"));

impl Scripts for PluginFeature {
    /// What the script commands add to the "/" menu: each that is on and can run, unless the chat's provider has a command of that name (`workspace.mjs` `menu`).
    fn choices(&self, state: &State, taken: &[String]) -> Vec<Value> {
        let Some(commands) = self.core.workspace().and_then(|ws| ws.get::<dyn Integrations>()).map(|integrations| integrations.script_commands_in(state))
        else {
            return Vec::new();
        };
        commands
            .iter()
            .filter(|command| {
                command.truthy("enabled") && !command.truthy("unavailable") && !command.text("name").is_some_and(|name| taken.iter().any(|known| known == name))
            })
            .map(script_choice)
            .collect()
    }

    fn command_in(&self, state: &State, _chat: &Chat, prompt: &str) -> Option<Value> {
        let commands = self.core.workspace()?.get::<dyn Integrations>()?.script_commands_in(state);
        candidate(&commands, prompt)
    }

    fn run(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, command: &Value, taken: &[String]) -> BoxFuture<Result<bool>> {
        let (ws, turn, command, taken) = (ws.clone(), turn.clone(), command.clone(), taken.to_vec());
        Box::pin(async move { run_typed_script(&ws, &turn, &command, &taken).await })
    }
}

/// Puts a message in the chat of the turn.
fn say(ws: &Workspace, turn: &Turn, message: Message) {
    if let Some(chat) = ws.write().chat_mut(&turn.chat_id) {
        chat.messages.push(message);
    }
}

fn message(role: &str, text: String, run: &str, plain: bool) -> Message {
    let mut message = Message { role: role.to_owned(), text: Some(text), time: Some(now_ms()), run_id: Some(run.to_owned()), ..Message::default() };
    if plain {
        message.extra.insert("plain".into(), json!(true));
    }
    message
}

/// Runs a typed script command as a turn with no model: busy while it runs, Stop ends it, its output is the reply (`runTypedScript`).
/// False when the harness has a command of that name, which wins.
async fn run_typed_script(ws: &Arc<Workspace>, turn: &Arc<Turn>, command: &Value, taken: &[String]) -> Result<bool> {
    let name = command.text("name").unwrap_or_default().to_owned();
    let args = command.text("args").unwrap_or_default().to_owned();
    let (scheduled, skills, run_id, bot) = {
        let state = ws.read();
        let bot = turn.speaking();
        turn.see(&state, |chat| match state.bot(&bot) {
            Some(bot) => rules::assert_access(&state, chat, [bot]),
            None => Ok(()),
        })?;
        let skills = turn.see(&state, |chat| ws.people(&state).access(chat, &turn.sender).skills);
        let scheduled = turn.run(&state, |run| !run.extra.at("scheduleId").is_null() || run.task_id.is_some()).unwrap_or(false);
        (scheduled, skills, turn.run_id.clone(), bot)
    };
    // A refusal is the run's reply, where its result goes (a routine's or a task's), else a plain command message. A scheduled run that is refused failed.
    let said = |text: String| -> Result<bool> {
        let kind = if scheduled { "assistant" } else { "command" };
        if scheduled {
            let failure = js::head(&text, 300).to_owned();
            turn.change_run(&mut ws.write(), |run| run.extra.put("scriptFailure", failure));
        }
        say(ws, turn, message(kind, text, &run_id, !scheduled));
        Ok(true)
    };
    let set_command = || turn.change_run(&mut ws.write(), |run| run.extra.put("command", name.clone()));
    // Running one needs the right to use skills (a team role's "use"): the owner has it, and so does a member whose role has it.
    if !skills {
        set_command();
        return said("Your team role can't use skills, so it can't run a script command.".to_owned());
    }
    let integrations = ws.get::<dyn Integrations>().ok_or_else(unsupported)?;
    let Some(runnable) = integrations.runnable_script(&name) else {
        set_command();
        let why = integrations
            .script_commands()
            .iter()
            .find(|item| item.text("name") == Some(&name))
            .map(|item| item.at("unavailable").clone())
            .filter(bk_base::json::truthy);
        let why = why.map_or_else(|| "Open Settings, Skills to look at it.".to_owned(), |why| js::string(&why));
        return said(format!("/{name} can't run. {why}"));
    };
    // A command of the chat's provider with the same name wins.
    if taken.contains(&name) {
        return Ok(false);
    }
    if turn.state().stopped || ws.is_closing() {
        return Ok(true);
    }
    set_command();
    let started = turn.run(&ws.read(), |run| (run.extra.at("recovery").truthy("commandStarted"), run.extra.truthy("recovery"))).unwrap_or_default();
    if started.0 || (turn.recovering && !started.1) {
        return Err(bk_base::Error::new("Botkins restarted during this command. Check its result before running it again."));
    }
    turn.change_run(&mut ws.write(), |run| run.extra.object_mut("recovery").put("commandStarted", true));
    run_script_command(ws, turn, &bot, &runnable, &name, &args).await?;
    Ok(true)
}

/// Runs the command's script, with the words after its name in `$BOTKINS_ARGS` and on standard input (`runScriptCommand`).
async fn run_script_command(ws: &Arc<Workspace>, turn: &Arc<Turn>, bot: &str, command: &Value, name: &str, args: &str) -> Result<()> {
    let runner: Arc<dyn ScriptRunner> = ws.get::<dyn ScriptRunner>().ok_or_else(unsupported)?;
    let (folder, project, home, scheduled, silent) = {
        let state = ws.read();
        let (folder, project) = turn.see(&state, |chat| (rules::folder_for(&state, chat), chat.project_id.clone()));
        let home = ws.homes().shell_home(ws, &state, turn);
        let (scheduled, silent) =
            turn.run(&state, |run| (!run.extra.at("scheduleId").is_null() || run.task_id.is_some(), run.extra.truthy("noOutput"))).unwrap_or_default();
        (folder, project, home, scheduled, silent)
    };
    let folder: PathBuf = folder.filter(|folder| !folder.as_os_str().is_empty()).unwrap_or_else(|| ws.dir().join("files").join(bot));
    std::fs::create_dir_all(&folder).map_err(|error| bk_base::Error::system(error.to_string()))?;
    turn.change_run(&mut ws.write(), |run| run.extra.put("command", name));
    if turn.state().stopped {
        return Ok(());
    }
    let mut env = scrubbed_environment(std::env::vars());
    for (key, value) in home.at("env").as_object().into_iter().flatten() {
        env.retain(|(known, _)| known != key);
        env.push((key.clone(), js::string(value)));
    }
    for (key, value) in [("BOTKINS_COMMAND", name), ("BOTKINS_ARGS", args), ("BOTKINS_CHAT_ID", turn.chat_id.as_str())] {
        env.retain(|(known, _)| known != key);
        env.push((key.to_owned(), value.to_owned()));
    }
    turn.state().intent = format!("Running /{name}");
    ws.mark("live");
    let owner = json!({"run": turn.run_id, "chat": turn.chat_id, "bot": bot, "project": project, "tool": "script", "interactive": true});
    // The person can press Stop: no time limit. Quitting Botkins ends it, as it ends a routine's script.
    let result = runner
        .run(ws, command.text("script").unwrap_or_default(), ScriptOptions { cwd: folder, input: args.to_owned(), env, owner, cancel: turn.cancel.clone() })
        .await;
    // A live audience change stopped this command because the output belonged to the old chat environment.
    if turn.state().more.truthy("discardPrivateOutput") || ws.is_closing() {
        return Ok(());
    }
    turn.change_run(&mut ws.write(), |run| run.extra.put("script", json!({"exitCode": result.at("exitCode")})));
    let reply = js::head(&ws.scrub(&script_reply(name, &result)), REPLY_LIMIT).to_owned();
    if !scheduled {
        say(ws, turn, message("command", reply, &turn.run_id, true));
        return Ok(());
    }
    // A routine's run or a task: its output is the run's reply. A script that fails ends the run as failed. There is no [SILENT] here: the output is the result.
    if !silent {
        say(ws, turn, message("assistant", reply, &turn.run_id, false));
    }
    let failed = result.at("exitCode") != &json!(0) || bk_base::json::truthy(result.at("error"));
    if !turn.state().stopped && failed {
        let how = if bk_base::json::truthy(result.at("error")) {
            format!(" could not start: {}", js::string(result.at("error")))
        } else if result.at("exitCode").is_null() {
            " was ended.".to_owned()
        } else {
            format!(" failed (exit code {}).", js::string(result.at("exitCode")))
        };
        let failure = format!("/{name}{how}");
        turn.change_run(&mut ws.write(), |run| run.extra.put("scriptFailure", failure));
    }
    Ok(())
}
