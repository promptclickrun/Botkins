//! What a typed "/command" does.
//!
//! Some are Botkins' own and cost no turn: `/reload-tools`, `/cost`, `/pair`. The others are found in
//! the menu of the chat's session: most are answered here, a skill or a tool goes to the bot with a
//! word on what the person chose, and a plugin's command is the prompt it stands for.
//!
//! Follows desktop/desktop/providers/commands.mjs, pair-command.mjs, and `reloadTools`,
//! `costCommand`, `runPairCommand`, `applyModelCommand` and the command half of `executeTurn` in
//! workspace.mjs.

use std::sync::{Arc, LazyLock};

use bk_a2ui::{
    consts::A2UI_BOTKINS_CATALOG_ID,
    surface::{ApplyMeta, ApplyOptions, apply_a2ui_messages},
};
use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, now_ms, refuse, time, uuid};
use bk_core::{BoxFuture, OWNER, Turn, Workspace, rules};
use bk_models::usage::{CostAsk, cost_text};
use bk_proto::session::call;
use bk_state::{Chat, Message, State};
use regex::Regex;
use tokio_util::sync::CancellationToken;

use crate::{
    TurnEngine,
    directives::{has_candidate, scan},
    failures::is_router,
    harness::Failure,
    models::{router_ready, validate},
    options,
    session::{Session, drafting},
    turn::command_line,
    voice,
};

/// What a message comes to in its turn.
pub(crate) enum Effect {
    /// It goes to the bot, as this prompt.
    Prompt(String),
    /// It is answered already.
    Said(Said),
}

#[derive(Default)]
pub(crate) struct Said {
    text: String,
    /// What can be chosen next: `[{ label, prompt, description }]`.
    options: Vec<Value>,
    /// The app shows its list of models.
    opens_models: bool,
}

fn said(text: impl Into<String>) -> Effect {
    Effect::Said(Said { text: text.into(), ..Said::default() })
}

/// Opens this computer for a new device. The host that lists the devices puts it among the services.
pub trait Pairing: Send + Sync {
    /// A code that works once: `{ code, url, hostName, addresses, expiresAt, relayEnabled, relayConnected }`.
    fn start(&self, minutes: Option<i64>) -> BoxFuture<Result<Value>>;
}

const LEVELS: [(&str, &str); 6] = [("manual", "ask"), ("ask", "ask"), ("read", "read"), ("assisted", "assisted"), ("allow-all", "all"), ("all", "all")];
const MOST_HITS: usize = 30;
const MOST_COMMAND_TEXT: usize = 128_000;

impl TurnEngine {
    /// What the person's text means for this turn.
    pub(crate) async fn resolve(
        self: &Arc<Self>,
        ws: &Arc<Workspace>,
        turn: &Arc<Turn>,
        session: &Session,
        prompt: &str,
    ) -> std::result::Result<Effect, Failure> {
        let (own, started, kept) = {
            let state = ws.read();
            let run = state.run(&turn.run_id);
            let recovery = run.map(|run| run.extra.at("recovery").clone()).unwrap_or_default();
            let own = run.is_some_and(|run| run.extra.truthy("planTurn") || run.extra.truthy("goalRevision")) || (turn.recovering && recovery.truthy("input"));
            (own, recovery.truthy("commandStarted"), recovery.is_object())
        };
        // The harness is never asked what an outside agent's text is: an agent's words are only
        // ever words, and never a command or a skill of the person's.
        if own || turn.sender.agent().is_some() {
            return Ok(Effect::Prompt(prompt.to_owned()));
        }
        if prompt.starts_with('/') {
            if started || (turn.recovering && !kept) {
                return Err(Error::new("Botkins restarted during this command. Check its result before running it again.").into());
            }
            turn.change_run(&mut ws.write(), |run| run.extra.object_mut("recovery").put("commandStarted", true));
        }
        if !has_candidate(prompt) {
            return Ok(Effect::Prompt(prompt.to_owned()));
        }
        // The tools are only listed when one is named: that can ask every server.
        static NAMES_TOOL: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?:^|[\s(\[{])/tool:").expect("a fixed pattern"));
        let menu = session.inventory(NAMES_TOOL.is_match(prompt)).await?;
        let choices = menu.list("choices");
        static COMMAND: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)^/([^\s/]+)(?:\s+(.*))?$").expect("a fixed pattern"));
        if let Some(found) = COMMAND.captures(prompt).filter(|found| !found[1].starts_with("tool:")) {
            let (typed, args) = (&found[1], found.get(2).map_or("", |args| args.as_str()));
            let name = typed.to_lowercase();
            let is_named = |choice: &&Value| {
                let named = |command: &str| command.to_lowercase() == name;
                choice.text("kind") != Some("Tool") && (choice.text("command").is_some_and(named) || choice.texts("aliases").into_iter().any(named))
            };
            let Some(item) = choices.iter().find(is_named) else {
                return Err(Error::new(format!("Unknown command /{typed}. Type / to see this chat’s capabilities.")).into());
            };
            if item.text("kind") != Some("Skill") {
                let command = item.text("command").unwrap_or_default();
                turn.change_run(&mut ws.write(), |run| run.extra.put("command", command));
                if item.text("source") == Some("plugin") {
                    return Ok(Effect::Prompt(ws.plugins().expand_command(ws, turn, &name, args)?));
                }
                if item.truthy("native") {
                    return Ok(Effect::Prompt(prompt.to_owned()));
                }
                return self.answer(ws, turn, session, command, args, choices).await;
            }
        }
        let named = scan(prompt, choices);
        if named.missing {
            return Err(Error::new("This tool is unavailable. Type / to refresh the list.").into());
        }
        if named.tools.is_empty() && named.skills.is_empty() {
            return Ok(Effect::Prompt(prompt.to_owned()));
        }
        let skills: Vec<String> = named.skill_names().into_iter().map(str::to_owned).collect();
        if let Some(first) = skills.first().cloned() {
            let starts = named.starts_with_skill();
            turn.change_run(&mut ws.write(), |run| {
                run.extra.put("skill", first.as_str());
                if skills.len() > 1 {
                    run.extra.put("skills", skills);
                }
                if starts {
                    run.extra.put("command", first);
                }
            });
        }
        // A skill alone at the start goes as it was typed.
        Ok(Effect::Prompt(if named.is_one_skill() { prompt.to_owned() } else { named.prompt(prompt) }))
    }

    /// Answers a command of Botkins' own menu.
    async fn answer(
        self: &Arc<Self>,
        ws: &Arc<Workspace>,
        turn: &Arc<Turn>,
        session: &Session,
        command: &str,
        args: &str,
        choices: &[Value],
    ) -> std::result::Result<Effect, Failure> {
        let id = turn.chat_id.as_str();
        let args = js::trim(args);
        Ok(match command {
            "model" => return self.model_command(ws, turn, session, args).await,
            "allow-all" => {
                set_approval(ws, id, Some("all"));
                said("Tools are approved automatically in this chat. Use /permissions default to follow the global setting.")
            }
            "permissions" if args.is_empty() => {
                let level = {
                    let state = ws.read();
                    let own = state.chat(id).and_then(|chat| chat.approval.clone());
                    own.unwrap_or_else(|| format!("global ({})", state.settings().text("approval").unwrap_or("undefined")))
                };
                let options = [
                    ("manual", "Ask for each request"),
                    ("read", "Allow read-only tools"),
                    ("assisted", "Let the provider review requests and ask when unsure"),
                    ("allow-all", "Approve all tools"),
                    ("default", "Follow the global setting"),
                ];
                let option = |(name, description): (&str, &str)| json!({"label": name, "prompt": format!("/permissions {name}"), "description": description});
                Effect::Said(Said { text: format!("Tool approvals · {level}"), options: options.map(option).to_vec(), opens_models: false })
            }
            "permissions" if args == "default" => {
                set_approval(ws, id, None);
                said("This chat follows the global approval setting.")
            }
            "permissions" => {
                let Some((_, level)) = LEVELS.iter().find(|(name, _)| *name == args) else {
                    return Err(Error::new("Use /permissions manual, read, assisted, allow-all or default.").into());
                };
                set_approval(ws, id, Some(level));
                said(format!("Chat approval level set to {args}."))
            }
            "reset-allowed-tools" => {
                clear_approvals(ws, &mut ws.write(), Some(id))?;
                set_approval(ws, id, Some("ask"));
                said("Approvals for this chat were forgotten. Tool requests ask again.")
            }
            "compact" => {
                session.compact(None).await?;
                self.prompts.lock().stale(&session.key);
                said("The conversation so far was summarized.")
            }
            "version" => {
                let version = self.harness.call(call::VERSION, json!({}), turn.cancel.clone()).await.map_err(Failure::from)?;
                said(version.as_str().unwrap_or_default())
            }
            "search" => said(search(ws, id, args)?),
            "cost" => said("/cost is answered by Botkins itself. Send it again."),
            "help" => {
                let line = |choice: &Value| {
                    let aliases: Vec<String> = choice.texts("aliases").into_iter().map(|alias| format!("/{alias}")).collect();
                    let aliases = if aliases.is_empty() { String::new() } else { format!(" ({})", aliases.join(", ")) };
                    format!("/{}{aliases} — {}", choice.text("command").unwrap_or_default(), choice.text("description").unwrap_or_default())
                };
                said(choices.iter().map(line).collect::<Vec<_>>().join("\n"))
            }
            // The rest are carried out by the app before a message is sent.
            other => said(format!("/{other} is handled by Botkins' window.")),
        })
    }

    async fn model_command(self: &Arc<Self>, ws: &Arc<Workspace>, turn: &Arc<Turn>, session: &Session, args: &str) -> std::result::Result<Effect, Failure> {
        let words = js::one_line(args);
        let parts: Vec<&str> = words.split(' ').filter(|part| !part.is_empty()).collect();
        let id = turn.chat_id.as_str();
        match parts.as_slice() {
            [] => return Ok(Effect::Said(Said { text: "Choose a model for this chat.".into(), options: Vec::new(), opens_models: true })),
            ["default", ..] => {
                if let Some(chat) = ws.write().chat_mut(id) {
                    chat.model = None;
                }
                self.clear_menus();
                return Ok(said("This chat follows its bot’s model and thinking default."));
            }
            [_, _, _, ..] => return Err(Error::new("Use /model <id> [thinking level].").into()),
            _ => {}
        }
        let catalog = self.catalog(ws).await;
        let wanted = parts[0].to_lowercase();
        // A model's id or its name. One of the plan this chat is on wins a tie.
        static SPACES: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\s+").expect("a fixed pattern"));
        let fits = |model: &&Value| {
            model.text("id").is_some_and(|id| id.to_lowercase() == wanted)
                || model.text("name").is_some_and(|name| SPACES.replace_all(&name.to_lowercase(), "-") == wanted)
        };
        let provider = turn.state().more.at("route").at("choice").text("provider").map(str::to_owned);
        let found: Vec<&Value> = catalog.iter().filter(fits).collect();
        let model = found.iter().find(|model| model.text("provider") == provider.as_deref()).or(found.first());
        let Some(model) = model else { return Err(Error::new("Unknown model. Type /model to choose one.").into()) };
        let mut choice = json!({"model": model.at("id"), "provider": model.at("provider")});
        choice.set("source", model.filled("source"));
        choice.set("reasoningEffort", parts.get(1).copied());
        self.apply_model(ws, turn, session, &catalog, &choice).await?;
        let name = [Some(model.text("name").unwrap_or_default()), parts.get(1).copied()]
            .into_iter()
            .flatten()
            .filter(|part| !part.is_empty())
            .collect::<Vec<_>>()
            .join(" · ");
        Ok(said(format!("Chat model set to {name}.")))
    }

    /// Changes the model of the chat a command was typed in, and of its session.
    async fn apply_model(
        self: &Arc<Self>,
        ws: &Arc<Workspace>,
        turn: &Arc<Turn>,
        session: &Session,
        catalog: &[Value],
        choice: &Value,
    ) -> std::result::Result<(), Failure> {
        let id = turn.chat_id.as_str();
        let (before, ready) = {
            let state = ws.read();
            (self.chosen_model(&state, rules::chat(&state, id)?), router_ready(&state))
        };
        let selection = if is_router(choice) {
            if !ready {
                return Err(Error::new("Turn on Botkins Router and choose its models in Settings › Botkins Router first.").into());
            }
            choice.as_object().cloned().unwrap_or_default()
        } else {
            let selection = validate(catalog, choice)?;
            session.switch_model(&selection).await?;
            selection
        };
        if let Some(chat) = ws.write().chat_mut(id) {
            chat.model = Some(selection);
        }
        self.note_switch(ws, id, &before, "command").await;
        self.clear_menus();
        Ok(())
    }

    /// Writes down what a command answered, or gives the prompt that goes to the bot.
    pub(crate) async fn carry_out(
        &self,
        ws: &Arc<Workspace>,
        turn: &Arc<Turn>,
        _session: &Session,
        effect: Effect,
    ) -> std::result::Result<Option<String>, Failure> {
        let said = match effect {
            Effect::Prompt(prompt) => return Ok(Some(prompt)),
            Effect::Said(said) => said,
        };
        let text = js::head(&without_terminal_codes(&said.text), MOST_COMMAND_TEXT).to_owned();
        let mut state = ws.write();
        let Some((chat, run)) = state.chat_and_run_mut(&turn.chat_id, &turn.run_id) else { return Ok(None) };
        if !said.options.is_empty() {
            run.extra.put("options", said.options);
        }
        if said.opens_models {
            run.extra.put("openModel", true);
        }
        let routine = !run.extra.at("scheduleId").is_null();
        if routine && js::trim(&text).is_empty() && run.extra.list("cards").is_empty() {
            run.extra.put("noOutput", true);
        }
        if !run.extra.truthy("noOutput") {
            chat.messages.push(command_line(Some(&run.id), None, &text));
        }
        Ok(None)
    }

    /// Puts the session in the chat's mode: plan mode for a plan that is being written, and out of
    /// it again.
    pub(crate) async fn apply_mode(&self, ws: &Arc<Workspace>, turn: &Arc<Turn>, session: &Session) -> std::result::Result<(), Failure> {
        let (drafts, plans, leaves, model) = {
            let state = ws.read();
            let run = state.run(&turn.run_id);
            let (drafts, implements) = run.map_or((false, false), |run| (drafting(run), run.extra.at("planTurn").text("kind") == Some("implement")));
            let chat = state.chat(&turn.chat_id);
            let plans = chat.is_some_and(|chat| chat.project_id.is_some() && chat.mode.as_deref() == Some("plan"));
            let applied = chat.is_some_and(|chat| chat.extra.truthy("planApplied"));
            (drafts, plans, applied || implements, chat.map(|chat| chat.extra.at("planModel").clone()).unwrap_or_default())
        };
        let applied = |applied: Option<bool>| {
            if let Some(chat) = ws.write().chat_mut(&turn.chat_id) {
                chat.extra.set("planApplied", applied);
            }
        };
        if drafts {
            if !session.set_mode("plan", &model).await {
                return Err(Error::new("Couldn't start plan mode. No work was started.").into());
            }
            applied(Some(true));
        } else if plans {
            if session.set_mode("plan", &model).await {
                applied(Some(true));
            }
        } else if leaves {
            session.set_mode("interactive", &Value::Null).await;
            applied(None);
        }
        Ok(())
    }

    /// `/reload-tools`: the next turn connects to Botkins' tools and the bot's servers again. The
    /// conversation stays.
    pub async fn reload_tools(self: &Arc<Self>, ws: &Arc<Workspace>, id: &str) -> Result<()> {
        let sessions = {
            let state = ws.read();
            let chat = rules::chat(&state, id)?;
            if ws.active.has(id) {
                refuse!("Wait for the reply to finish, then reload the tools.");
            }
            sessions_of(chat, None)
        };
        self.clear_menus();
        self.prompts.lock().stale_where(&|record| record.text("chatId") == Some(id));
        for session in sessions {
            let _ = self.harness.call(call::RELEASE, json!({"sessionId": session}), CancellationToken::new()).await;
        }
        let mut state = ws.write();
        if let Some(chat) = state.chat_mut(id) {
            chat.messages.push(command_line(None, None, "Tools reloaded. The next reply connects to every tool again."));
            chat.time = now_ms();
        }
        Ok(())
    }

    /// [`TurnEngine::reload_tools`] for every chat of a bot. One in a turn reloads when it ends.
    pub fn reload_bot_tools(self: &Arc<Self>, ws: &Arc<Workspace>, bot: &str) -> Result<()> {
        rules::bot(&ws.read(), bot)?;
        self.clear_menus();
        self.prompts.lock().stale_where(&|record| record.text("botId") == Some(bot));
        self.release_bot(ws, bot, true);
        Ok(())
    }

    /// What this bot's sessions were told (every bot's, with none named) isn't true any more: the
    /// next turn of each tells it anew. Asks for no state, so it can be called with or without it.
    pub fn forget_told(&self, bot: Option<&str>) {
        self.prompts.lock().stale_where(&|record| bot.is_none_or(|bot| record.text("botId") == Some(bot)));
    }

    /// An account or tool list changed. The harness knows which sessions are warm,
    /// including helpers. A session that is replying closes only after its turn.
    pub fn release_servers(&self, ws: &Workspace) {
        self.clear_menus();
        self.forget_told(None);
        if ws.is_closing() {
            return;
        }
        let harness = self.harness.clone();
        let stop = ws.closing().child_token();
        tokio::spawn(async move {
            let _ = harness.call(call::RELEASE, json!({"busy": true}), stop).await;
        });
    }

    /// Lets go of the warm sessions of a bot, so its next turns begin with what it has now.
    pub fn release_bot(self: &Arc<Self>, ws: &Workspace, bot: &str, busy: bool) {
        let sessions: Vec<String> = ws.read().chats().iter().flat_map(|chat| sessions_of(chat, Some(bot))).collect();
        self.release(sessions, busy);
    }

    /// Lets go of warm sessions. With `busy`, one in a turn goes when that turn ends.
    pub(crate) fn release(self: &Arc<Self>, sessions: Vec<String>, busy: bool) {
        if sessions.is_empty() {
            return;
        }
        let engine = self.clone();
        tokio::spawn(async move {
            for session in sessions {
                let _ = engine.harness.call(call::RELEASE, json!({"sessionId": session, "busy": busy}), CancellationToken::new()).await;
            }
        });
    }

    /// `/cost`: what this turn and this chat cost, the last turns, or the workspace. Answered at
    /// once, also while a reply is being written.
    pub(crate) async fn cost_command(&self, ws: &Arc<Workspace>, id: &str, text: &str, given: &Map) -> Result<()> {
        static FORM: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?i)^/cost(?:\s+(\S+))?\s*$").expect("a fixed pattern"));
        let form = FORM.captures(js::trim(text)).and_then(|found| found.get(1)).map_or("", |form| form.as_str());
        let of_workspace = ["day", "today", "week", "month"].contains(&form.to_lowercase().as_str());
        let answer = {
            let state = ws.read();
            let chat = rules::chat(&state, id)?;
            let special = ["channel", "helper", "hostDispatch"].iter().any(|key| chat.extra.truthy(key));
            let private = given.at("author").filled("memberId").is_none()
                && !given.truthy("from")
                && !given.truthy("proactiveCheck")
                && chat.created_by.is_none()
                && !special
                && ws.people(&state).of(chat).invited.is_empty();
            if of_workspace && !private {
                "Workspace totals can be read only by the host owner in a private chat.".to_owned()
            } else {
                let running = ws.active.get(id).map(|turn| turn.run_id.clone());
                let zone = time::local_zone();
                let ask = CostAsk { chat_id: id, run_id: running.as_deref(), form, now: now_ms(), time_zone: Some(&zone) };
                cost_text(&state, &ask).unwrap_or_else(|error| error.message().to_owned())
            }
        };
        // No message of the person's: a model never sees this in the chat's history.
        let mut state = ws.write();
        if let Some(chat) = state.chat_mut(id) {
            chat.messages.push(command_line(None, None, &answer));
            chat.time = now_ms();
        }
        Ok(())
    }

    /// Whether this person may open the computer for a new device from this chat.
    pub fn may_pair(&self, ws: &Workspace, state: &State, chat: Option<&Chat>, person: &str) -> bool {
        if person != OWNER || ws.services.get::<dyn Pairing>().is_none() {
            return false;
        }
        chat.is_none_or(|chat| {
            let special = ["channel", "helper", "hostDispatch"].iter().any(|key| chat.extra.truthy(key));
            !special && chat.created_by.is_none() && ws.people(state).of(chat).invited.is_empty()
        })
    }

    /// `/pair [minutes]`: a card with a code that pairs one device.
    pub(crate) async fn pair_command(&self, ws: &Arc<Workspace>, id: &str, text: &str, given: &Map) -> Result<()> {
        let prompt = options::message_text(text, options::MESSAGE_CHARS)?;
        let minutes = pair_minutes(&prompt)?;
        let others = ["taskId", "panelId", "reaction", "proactiveCheck", "from"];
        if !given.yes("allowScript")
            || given.at("author").filled("memberId").is_some()
            || !given.at("scheduleId").is_null()
            || others.iter().any(|key| given.truthy(key))
        {
            refuse!("Only the host owner can run /pair interactively.");
        }
        {
            let state = ws.read();
            if !self.may_pair(ws, &state, Some(rules::chat(&state, id)?), OWNER) {
                if ws.services.get::<dyn Pairing>().is_some() {
                    refuse!("/pair only runs in a private owner chat so other people cannot see the pairing code.");
                }
                refuse!("Phone pairing is not available in this host process. Run `botkins pair` on the host.");
            }
        }
        let info = ws.need::<dyn Pairing>()?.start(minutes).await?;
        let now = now_ms();
        let (surface, words) = pair_card(&info, now)?;
        let mut state = ws.write();
        let Some(chat) = state.chat_mut(id) else { refuse!("Unknown chat") };
        let mut message = Message::new("user", prompt.clone(), now);
        message.client_message_id = options::client_message_id(given).map(str::to_owned);
        message.extra.set("promptTags", Some(options::prompt_tags(&prompt, given.at("promptTags"))).filter(|tags| !tags.is_empty()));
        voice::add_user_message(chat, message, None);
        let mut answer = Message::new("command", words, now);
        answer.extra.put("textFromCards", true);
        answer.extra.put("a2uiSurfaces", vec![surface]);
        chat.messages.push(answer);
        chat.time = now;
        Ok(())
    }
}

/// The ids of the sessions a chat's conversations have at the harness: its own, its members' and its
/// helpers', of the forks it keeps too. Only this bot's, when one is named.
pub(crate) fn sessions_of(chat: &Chat, bot: Option<&str>) -> Vec<String> {
    let one = |id: &str| bot.is_none_or(|bot| bot == id);
    let group = rules::is_group(chat);
    let mut all = Vec::new();
    let whole = Value::Object(bk_state::Doc::to_map(chat));
    let forks = chat.extra.at("savedForks").as_object().into_iter().flat_map(Map::values);
    for held in [&whole].into_iter().chain(forks) {
        let own = held.filled("sessionId").unwrap_or(&chat.id).to_owned();
        if !group && one(&chat.bot_id) {
            held_sessions(held, &own, &mut all);
        }
        for (id, member) in held.at("members").as_object().into_iter().flatten().filter(|(id, _)| group && one(id)) {
            held_sessions(member, &rules::member_session(chat, id), &mut all);
        }
        for (id, helper) in held.at("helpers").as_object().into_iter().flatten().filter(|(id, _)| one(id)) {
            held_sessions(helper, &format!("{own}-team-{id}"), &mut all);
        }
    }
    all
}

/// The sessions one conversation's record names, those on other models of the router's among them.
pub(crate) fn held_sessions(held: &Value, own: &str, all: &mut Vec<String>) {
    let mut add = |id: &str| {
        if !all.iter().any(|held| held == id) {
            all.push(id.to_owned());
        }
    };
    for entry in held.at("sessions").as_object().into_iter().flat_map(Map::values) {
        add(entry.filled("ref").unwrap_or(own));
    }
    if held.truthy("established") {
        add(held.filled("sessionId").unwrap_or(own));
    }
    for route in held.at("routes").as_object().into_iter().flat_map(Map::values) {
        if let Some(id) = route.filled("sessionId") {
            held_sessions(route, id, all);
        }
    }
}

/// A program's words without the codes that colour a terminal (`stripVTControlCharacters`).
fn without_terminal_codes(text: &str) -> String {
    static CODES: LazyLock<Regex> = LazyLock::new(|| {
        let link = r"(?:(?:(?:;[-a-zA-Z0-9/#&.:=?%@~_]+)*|[a-zA-Z0-9]+(?:;[-a-zA-Z0-9/#&.:=?%@~_]*)*)?(?:\x07|\x1B\x5C|\x{9C}))";
        let code = r"(?:(?:[0-9]{1,4}(?:;[0-9]{0,4})*)?[0-9A-PR-TZcf-ntqry=><~])";
        Regex::new(&format!(r"[\x1B\x{{9B}}][\[\]()#;?]*(?:{link}|{code})")).expect("a fixed pattern")
    });
    CODES.replace_all(text, "").into_owned()
}

fn set_approval(ws: &Workspace, id: &str, level: Option<&str>) {
    if let Some(chat) = ws.write().chat_mut(id) {
        chat.approval = level.map(str::to_owned);
    }
}

/// Forgets what was allowed for good in a chat, or in every one.
pub fn clear_approvals(ws: &Workspace, state: &mut State, chat: Option<&str>) -> Result<()> {
    let ids: Vec<String> = match chat {
        Some(id) => vec![rules::chat(state, id)?.id.clone()],
        None => state.chats().iter().filter(|chat| chat.extra.has("approvals")).map(|chat| chat.id.clone()).collect(),
    };
    for id in ids {
        if let Some(chat) = state.chat_mut(&id) {
            chat.extra.shift_remove("approvals");
        }
    }
    for feature in ws.every_feature() {
        feature.approvals_cleared(state, chat);
    }
    Ok(())
}

/// The last messages of a chat with these words in them.
fn search(ws: &Workspace, id: &str, query: &str) -> Result<String> {
    let query = query.to_lowercase();
    if query.is_empty() {
        refuse!("Use /search followed by text.");
    }
    let messages = rules::chat(&ws.read(), id)?.messages.clone();
    let hit = |message: &&Message| message.words().to_lowercase().contains(&query);
    let mut hits: Vec<String> =
        messages.iter().rev().skip(1).filter(hit).take(MOST_HITS).map(|message| format!("{} · {}", message.role, js::head(message.words(), 600))).collect();
    hits.reverse();
    Ok(if hits.is_empty() { "No matching messages.".into() } else { hits.join("\n\n") })
}

const MOST_PAIR_MINUTES: i64 = 24 * 60;

/// The minutes of `/pair`, `/pair 15` or `/pair --ttl 15`.
fn pair_minutes(text: &str) -> Result<Option<i64>> {
    static PAIR: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?is)^/pair(?:\s+(.*))?$").expect("a fixed pattern"));
    let Some(found) = PAIR.captures(js::trim(text)) else { refuse!("Not a /pair command.") };
    let words = js::one_line(found.get(1).map_or("", |rest| rest.as_str()));
    let value = match words.split(' ').filter(|word| !word.is_empty()).collect::<Vec<_>>().as_slice() {
        [] => return Ok(None),
        [value] | ["--ttl" | "-t", value] => (*value).to_owned(),
        _ => String::new(),
    };
    let whole = Some(&value).filter(|value| !value.is_empty() && value.bytes().all(|byte| byte.is_ascii_digit())).and_then(|value| value.parse::<i64>().ok());
    match whole.filter(|minutes| (1..=MOST_PAIR_MINUTES).contains(minutes)) {
        Some(minutes) => Ok(Some(minutes)),
        None => refuse!("Usage: /pair [minutes] (whole number from 1 to {MOST_PAIR_MINUTES}, default 5)."),
    }
}

/// A code as people read it: in groups.
fn grouped(code: &str) -> String {
    let code: String = code.chars().filter(char::is_ascii_alphanumeric).collect::<String>().to_uppercase();
    if code.len() == 10 {
        return format!("{}-{}", &code[..5], &code[5..]);
    }
    code.as_bytes().chunks(4).map(|group| String::from_utf8_lossy(group).into_owned()).collect::<Vec<_>>().join("-")
}

fn duration(minutes: i64) -> String {
    let (count, one) = if minutes >= 60 && minutes % 60 == 0 { (minutes / 60, "hour") } else { (minutes, "minute") };
    format!("{count} {one}{}", if count == 1 { "" } else { "s" })
}

/// The card with a pairing code, and the same in words.
fn pair_card(info: &Value, now: i64) -> Result<(Value, String)> {
    let id = format!("pair-{}", &uuid()[..8]);
    let code = grouped(info.text("code").unwrap_or_default());
    let url = js::trim(info.text("url").unwrap_or_default());
    let host = info.text("hostName").map(js::trim).filter(|name| !name.is_empty()).unwrap_or("This computer");
    let addresses: Vec<&str> = info.texts("addresses").into_iter().map(js::trim).filter(|address| !address.is_empty()).collect();
    let relayed = info.truthy("relayEnabled");
    let address = match (addresses.is_empty(), relayed) {
        (false, _) => addresses.join(" or "),
        (true, true) => "Through the relay (no local network address)".into(),
        (true, false) => "No local network address".into(),
    };
    let ends = info.whole("expiresAt").unwrap_or(now);
    let lasts = duration(js::round((ends - now) as f64 / 60_000.0).max(1.0) as i64);
    let at = time::in_zone(ends, None).strftime("%-I:%M %p").to_string();
    let (network, tone) = match (relayed, info.truthy("relayConnected")) {
        (true, true) => ("Relay online", "positive"),
        (true, false) => ("Relay enabled", "neutral"),
        (false, _) => ("Same network", "neutral"),
    };
    let copies = |id: &str, variant: &str, text: &str| json!({"id": id, "component": "Button", "variant": variant, "child": format!("{id}_lbl"), "action": {"functionCall": {"@call": "copyToClipboard", "args": {"text": text}}}});
    let label = |id: &str, text: &str| json!({"id": format!("{id}_lbl"), "component": "Text", "text": text});
    let mut actions = vec!["btn_copy_link", "btn_copy_code"];
    let mut components = vec![
        json!({"id": "root", "component": "Card", "child": "col"}),
        json!({"id": "col", "component": "Column", "children": ["title", "caption", "badges", "details", "note", "actions"]}),
        json!({"id": "title", "component": "Text", "variant": "h3", "text": "Pair a new device"}),
        json!({"id": "caption", "component": "Text", "variant": "caption", "text": format!("{host} · Single-use code · Expires at {at}")}),
        json!({"id": "badges", "component": "Row", "justify": "start", "align": "center", "children": ["badge_use", "badge_ttl", "badge_net"]}),
        json!({"id": "badge_use", "component": "Badge", "label": "Single-use", "tone": "accent"}),
        json!({"id": "badge_ttl", "component": "Badge", "label": format!("Expires in {lasts}"), "tone": "warning"}),
        json!({"id": "badge_net", "component": "Badge", "label": network, "tone": tone}),
        json!({"id": "details", "component": "Table", "columns": ["Field", "Value"], "rows": [["Code", code], ["Address", address], ["Link", url]]}),
        json!({"id": "note", "component": "Text", "variant": "caption", "text": "Keep this private: anyone with this code or link can pair a device to this host."}),
        copies("btn_copy_link", "primary", url),
        label("btn_copy_link", "Copy link"),
        copies("btn_copy_code", "default", &code),
        label("btn_copy_code", "Copy code"),
    ];
    if let Some(first) = addresses.first() {
        actions.push("btn_copy_address");
        components.push(copies("btn_copy_address", "default", first));
        components.push(label("btn_copy_address", "Copy address"));
    }
    actions.push("btn_dismiss");
    components.push(
        json!({"id": "btn_dismiss", "component": "Button", "variant": "borderless", "child": "btn_dismiss_lbl", "action": {"event": {"name": "dismiss"}}}),
    );
    components.push(label("btn_dismiss", "Dismiss"));
    components.push(json!({"id": "actions", "component": "Row", "justify": "start", "align": "center", "children": actions}));
    let messages = json!([
        {"version": "1.0", "createSurface": {"surfaceId": id, "catalogId": A2UI_BOTKINS_CATALOG_ID}},
        {"version": "1.0", "updateComponents": {"surfaceId": id, "components": components}},
    ]);
    let meta = ApplyMeta { now: Some(now as f64), ..ApplyMeta::default() };
    let made = apply_a2ui_messages(&[], &messages, &meta, &ApplyOptions::default()).map_err(|error| Error::new(error.to_string()))?;
    let Some((_, surface)) = made.surfaces.into_iter().find(|(held, _)| *held == id) else { refuse!("Failed to construct pairing card.") };
    let words = [
        format!("Pair a new device with {host}"),
        format!("Code: {code}"),
        format!("Address: {address}"),
        format!("Link: {url}"),
        format!("Expires at {at} ({lasts}). Single-use; keep it private."),
    ];
    Ok((surface, words.join("\n")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_minutes_of_a_pairing_code_are_checked() {
        assert_eq!(pair_minutes("/pair").unwrap(), None);
        assert_eq!((pair_minutes("/pair 15").unwrap(), pair_minutes("/PAIR  --ttl 1440").unwrap()), (Some(15), Some(1440)));
        for wrong in ["/pair 0", "/pair 1441", "/pair 5m", "/pair 1 2", "/pair --ttl", "/pair -5"] {
            assert_eq!(pair_minutes(wrong).unwrap_err().message(), "Usage: /pair [minutes] (whole number from 1 to 1440, default 5).", "{wrong}");
        }
    }

    #[test]
    fn a_programs_colours_are_taken_out() {
        assert_eq!(without_terminal_codes("\u{1b}[31mred\u{1b}[0m and \u{1b}]8;;https://x.y\u{7}link\u{1b}]8;;\u{7}"), "red and link");
    }

    #[test]
    fn every_session_of_a_chat_is_named_once() {
        let chat = |value: Value| <Chat as bk_state::Doc>::from_map(value.as_object().cloned().unwrap());
        let one = chat(json!({
            "id": "c", "botId": "b", "established": true, "sessionId": "s1", "sessions": {"botkins": {"ref": "s1"}, "pi": {}},
            "helpers": {"h": {"established": true, "routes": {"x": {"sessionId": "r1", "established": true}}}},
            "savedForks": {"f": {"sessionId": "s2", "established": true}},
        }));
        assert_eq!(sessions_of(&one, None), ["s1", "s1-team-h", "r1", "s2"]);
        assert_eq!(sessions_of(&one, Some("h")), ["s1-team-h", "r1"]);
        let group =
            chat(json!({"id": "g", "botId": "a", "botIds": ["a", "b"], "members": {"a": {"established": true}, "b": {"sessions": {"botkins": {"ref": "x"}}}}}));
        assert_eq!((sessions_of(&group, None), sessions_of(&group, Some("b"))), (vec!["g-a".to_owned(), "x".into()], vec!["x".to_owned()]));
    }

    #[test]
    fn a_pairing_card_says_how_long_and_how() {
        let info = json!({"code": "ABCDE12345", "url": "https://x/#p", "hostName": " Mac ", "addresses": ["10.0.0.2:1", ""], "expiresAt": 300_000 + 7, "relayEnabled": true});
        let (surface, words) = pair_card(&info, 7).unwrap();
        assert!(words.starts_with("Pair a new device with Mac\nCode: ABCDE-12345\nAddress: 10.0.0.2:1\nLink: https://x/#p\nExpires at "), "{words}");
        assert!(words.ends_with("(5 minutes). Single-use; keep it private."), "{words}");
        assert!(surface.text("surfaceId").is_some_and(|id| id.starts_with("pair-")));
        assert_eq!(
            (grouped("abcd1234"), duration(120), duration(90), duration(1)),
            ("ABCD-1234".into(), "2 hours".into(), "90 minutes".into(), "1 minute".into())
        );
    }
}
