//! The "/" menu of a chat: what its session lists, and the person's own script commands.
//!
//! A chat with a conversation asks that session. A new one, or a bot without a chat, asks a session
//! that is kept for menus alone: it never gets a message, so looking at the menu starts nothing.
//!
//! Follows `catalog`, `inventory` and `menuTarget` in desktop/desktop/workspace.mjs.

use std::{collections::HashMap, sync::Arc, time::Duration};

use bk_base::{Json, JsonMut, Result, Value, js, json, now_ms, refuse, uuid};
use bk_core::{
    OWNER, Turn, Workspace,
    chat_model::{self, Inputs},
    rules,
};
use bk_proto::session::call;
use bk_state::{Chat, State};
use parking_lot::Mutex;
use sha2::{Digest, Sha256};

use crate::{TurnEngine, background::quiet_opening, harness::Failure, plans::supports_goal, session::Session};

const MOST_MENUS: usize = 16;
const FRESH: Duration = Duration::from_secs(60);
/// A menu that was taken while a server started is not whole: it is asked for again soon.
const FRESH_UNFINISHED: Duration = Duration::from_secs(2);

/// The menus of the last minute.
#[derive(Default)]
pub(crate) struct Menus(Mutex<Kept>);

#[derive(Default)]
struct Kept {
    by_chat: HashMap<String, (Value, i64)>,
    /// Goes up when what the menus are made of changed: one that was asked for before isn't kept.
    generation: u64,
}

impl Menus {
    fn get(&self, key: &str) -> Option<Value> {
        self.0.lock().by_chat.get(key).filter(|(_, until)| *until > now_ms()).map(|(menu, _)| menu.clone())
    }

    fn generation(&self) -> u64 {
        self.0.lock().generation
    }

    fn put(&self, key: &str, menu: &Value, generation: u64) {
        let mut kept = self.0.lock();
        if kept.generation != generation {
            return;
        }
        let now = now_ms();
        kept.by_chat.retain(|_, (_, until)| *until > now);
        if kept.by_chat.len() >= MOST_MENUS
            && let Some(oldest) = kept.by_chat.iter().min_by_key(|(_, (_, until))| *until).map(|(key, _)| key.clone())
        {
            kept.by_chat.remove(&oldest);
        }
        let waits = menu.list("servers").iter().any(|server| server.text("status") == Some("pending"));
        let fresh = if waits { FRESH_UNFINISHED } else { FRESH };
        kept.by_chat.insert(key.to_owned(), (menu.clone(), now + i64::try_from(fresh.as_millis()).unwrap_or(0)));
    }

    fn clear(&self, key: Option<&str>) {
        let mut kept = self.0.lock();
        match key {
            Some(key) => {
                kept.by_chat.remove(key);
            }
            None => {
                kept.by_chat.clear();
                kept.generation += 1;
            }
        }
    }
}

/// The names a menu has taken, for the script commands beside it.
fn names(choices: &[Value]) -> Vec<String> {
    let taken = choices.iter().filter(|choice| choice.text("kind") != Some("Tool"));
    taken.flat_map(|choice| choice.text("command").into_iter().chain(choice.texts("aliases")).map(str::to_lowercase).collect::<Vec<_>>()).collect()
}

impl TurnEngine {
    /// How many menus are kept now.
    pub fn menus_kept(&self) -> usize {
        self.menus.0.lock().by_chat.len()
    }

    /// Something that menus list changed.
    pub fn clear_menus(&self) {
        self.menus.clear(None);
    }

    pub(crate) fn forget_menu(&self, chat: &str) {
        self.menus.clear(Some(chat));
    }

    /// The turn of the session that lists the menu of a bot, or of a chat without a conversation,
    /// and the id of that session. A chat's own model or project changes what its menu shows.
    pub(crate) fn menu_turn(&self, ws: &Arc<Workspace>, state: &State, chat: &Chat) -> (Arc<Turn>, String) {
        let kept = || {
            let member = || Some(chat.extra.at("members").at(&chat.bot_id).at("botModel").clone()).filter(Value::is_object);
            let channel = chat.extra.truthy("topicChannel");
            if channel { chat_model::speaker_default(state, chat, &chat.bot_id, &Inputs::of_turn(state, chat)) } else { member() }
        };
        let own = chat.model.clone().map(Value::Object).or_else(kept);
        let model = own.or_else(|| Some(chat.extra.at("botModel").clone()).filter(Value::is_object));
        let mut key = chat.bot_id.clone() + chat.extra.text("folder").unwrap_or_default();
        if let Some(project) = &chat.project_id {
            key += &format!("\n{project}");
        }
        if let Some(model) = &model {
            key += &format!("\n{}", js::stringify(model));
        }
        if let Some(speed) = chat.extra.filled("fastMode") {
            key += &format!("\nspeed={speed}");
        }
        let digest: String = Sha256::digest(key.as_bytes()).iter().take(12).map(|byte| format!("{byte:02x}")).collect();
        let id = format!("menu-{digest}");
        let mut view =
            Chat { id: id.clone(), bot_id: chat.bot_id.clone(), project_id: chat.project_id.clone(), created_by: chat.created_by.clone(), ..Chat::default() };
        view.model = model.and_then(|model| model.as_object().cloned());
        view.extra.put("menu", true);
        for key in ["folder", "fastMode"] {
            view.extra.set(key, crate::options::present(chat.extra.at(key)));
        }
        (self.quiet_turn(ws, chat, Some(view)), id)
    }

    /// The menu of a chat, or of a bot when there is no chat yet, for this person.
    pub async fn catalog_of(self: &Arc<Self>, ws: &Arc<Workspace>, bot: &str, id: Option<&str>, fresh: bool, person: &str) -> Result<Value> {
        let mut menu = self.inventory(ws, bot, id, fresh).await?;
        if !menu.at("choices").is_array() {
            return Ok(menu);
        }
        let state = ws.read();
        let chat = id.and_then(|id| state.chat(id));
        let pairs = self.may_pair(ws, &state, chat, person);
        let goals = person == OWNER && chat.is_none_or(supports_goal);
        let plans = person == OWNER && chat.is_none_or(|chat| self.can_plan(ws, &state, chat));
        // Everyone whose chat it is, and who asks, has to be allowed what is listed.
        let people = ws.people(&state);
        let of = |id: Option<&str>| people.access_of(id.filter(|id| *id != OWNER));
        let (own, theirs) = (of(Some(person)), of(chat.and_then(|chat| chat.created_by.as_deref())));
        let restricted = chat.is_some_and(|chat| chat.extra.truthy("channel") && ws.channels().tool_profile(chat) == "restricted");
        let (skills, plugins) = (own.skills && theirs.skills, own.plugins && theirs.plugins && !restricted);
        let choices = menu.list_mut("choices");
        choices.retain(|choice| {
            let ours = |command: &str| choice.text("command") == Some(command) && choice.text("source") == Some("Botkins");
            (pairs || choice.text("command") != Some("pair"))
                && (goals || !ours("goal"))
                && (plans || !ours("plan"))
                && (plugins || choice.text("source") != Some("plugin"))
                && (skills || choice.text("kind") != Some("Skill"))
        });
        if skills {
            let taken = names(choices);
            choices.extend(ws.scripts().choices(&state, &taken));
        }
        Ok(menu)
    }

    /// What the session lists.
    pub(crate) async fn inventory(self: &Arc<Self>, ws: &Arc<Workspace>, bot: &str, id: Option<&str>, fresh: bool) -> Result<Value> {
        let chat = {
            let state = ws.read();
            rules::bot(&state, bot)?;
            match id {
                Some(id) => match state.chat(id).filter(|chat| chat.bot_id == bot) {
                    Some(chat) => chat.clone(),
                    None => refuse!("Chat does not belong to this bot"),
                },
                None => Chat { id: uuid(), bot_id: bot.to_owned(), ..Chat::default() },
            }
        };
        let key = id.unwrap_or(bot);
        if !fresh && let Some(menu) = self.menus.get(key) {
            return Ok(menu);
        }
        let generation = self.menus.generation();
        let running = id.and_then(|id| ws.active.get(id));
        let scripts = running.as_ref().is_some_and(|turn| turn.parts.get::<crate::start::Given>().is_some_and(|given| given.script.is_some()));
        if let Some(turn) = running.filter(|turn| !scripts && !turn.state().finishing) {
            let open = self.session_of(&turn).await?;
            let answer = self.harness.call(call::INVENTORY, json!({"sessionId": open.id, "tools": true}), turn.cancel.clone()).await;
            return answer.map_err(|error| Failure::from(error).into());
        }
        let has_replies = chat.established == Some(true) && chat.messages.iter().rev().any(|message| message.role == "assistant");
        let (turn, session) = if has_replies && !scripts { (self.quiet_turn(ws, &chat, None), chat.id.clone()) } else { self.menu_turn(ws, &ws.read(), &chat) };
        let menu = {
            let lock = self.lock_of(&session);
            let _one = lock.lock().await;
            if !fresh && let Some(menu) = self.menus.get(key) {
                return Ok(menu);
            }
            let session: Session = self.open_session(ws, &turn, quiet_opening(&turn)).await?;
            let menu = session.inventory(true).await;
            session.close(false).await;
            menu?
        };
        self.menus.put(key, &menu, generation);
        Ok(menu)
    }

    /// The names of the commands a bot's menu has, without the script commands.
    pub async fn command_names(self: &Arc<Self>, ws: &Arc<Workspace>, bot: &str) -> Result<Vec<String>> {
        let menu = self.inventory(ws, bot, None, false).await?;
        Ok(names(menu.list("choices")))
    }

    /// The names of the commands the chat's own session has: a script command of the same name gives
    /// way to them.
    pub(crate) async fn taken_commands(self: &Arc<Self>, ws: &Arc<Workspace>, turn: &Arc<Turn>) -> Result<Vec<String>> {
        let menu = self.inventory(ws, &turn.speaking(), Some(&turn.chat_id), false).await?;
        Ok(names(menu.list("choices")))
    }
}
