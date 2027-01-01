//! A person's proactive checks share the routine scheduler, the board and the workspace's chat permissions.
use std::sync::{Arc, OnceLock, Weak};

use async_trait::async_trait;
use bk_base::{Error, Json, JsonMut, Result, Value, json, now_ms};
use bk_core::Workspace;
use bk_following::feature::Following;
use bk_learning::{
    feature::Learns,
    links::{Board, Replies},
};
use bk_memory::{
    access::can_bot_see_entry,
    files::read_all_bank_entries,
    guard::is_precise_location_text,
    live::Live,
    memory::{Memory, PROMPT_MAX},
    val::is_live_entry,
};
use bk_proactive::{Proactively, agent::Agent, outside::Around};
use bk_projects::notes::{Facts, Filter, Notes, Scope as NoteScope};
use bk_routines::{
    dispatch::Extra,
    install::Parts,
    outside::{Proactive, Scope},
    routines::{Opts, Routines, new_chat},
};
use bk_state::{Chat, Run, State};
use bk_tools::{
    data::Data,
    decide::{Scene, Task, policy_for},
    tools::Reads,
};
use bk_upkeep::runner::Upkeep;

use crate::boards::Boards;

/// The agent owns this side. Routines keep only the return path to the agent.
pub struct RoutineChecks {
    ws: Weak<Workspace>,
    clock: OnceLock<Weak<Parts>>,
    board: Arc<Boards>,
    learning: Weak<Learns>,
    upkeep: OnceLock<Weak<Upkeep>>,
    following: OnceLock<Weak<Following>>,
    /// The saved tool choices, the same ones a turn's tools are decided by.
    tools: Data,
}

/// Memory is only read here, so nothing is asked of its neighbours.
struct Reading;

impl bk_memory::ground::Neighbours for Reading {}

impl RoutineChecks {
    pub fn new(ws: &Arc<Workspace>, board: Arc<Boards>, learning: &Arc<Learns>) -> Arc<Self> {
        Arc::new(Self {
            ws: Arc::downgrade(ws),
            clock: OnceLock::new(),
            board,
            learning: Arc::downgrade(learning),
            upkeep: OnceLock::new(),
            following: OnceLock::new(),
            tools: Data::new(ws.store().clone()),
        })
    }

    pub fn connect(&self, parts: &Arc<Parts>) {
        let _ = self.clock.set(Arc::downgrade(parts));
    }

    /// Where what a check spends is added up.
    pub fn connect_upkeep(&self, upkeep: &Arc<Upkeep>) {
        let _ = self.upkeep.set(Arc::downgrade(upkeep));
    }

    /// Where the private matters are kept.
    pub fn connect_following(&self, following: &Arc<Following>) {
        let _ = self.following.set(Arc::downgrade(following));
    }

    fn parts(&self) -> Option<Arc<Parts>> {
        self.clock.get().and_then(Weak::upgrade)
    }
}

impl Around for RoutineChecks {
    fn rearm(&self) {
        if let Some(parts) = self.parts() {
            parts.scheduler.poke();
        }
    }

    fn memory_context(&self, state: &State, bot: &str) -> String {
        let Some(ws) = self.ws.upgrade() else { return String::new() };
        Memory::new(&Live::new(&ws, state), &Reading).context(bot, PROMPT_MAX).unwrap_or_default()
    }

    fn routine_create(&self, state: &mut State, fields: &Value, now: i64, created_by: Option<&str>) -> Result<String> {
        let ws = self.ws.upgrade().ok_or_else(|| Error::new("Botkins is closing"))?;
        let parts = self.parts().ok_or_else(|| Error::new("Routines aren't available."))?;
        parts.routines.create_in(&ws, state, fields, now, created_by, &mut Opts::default())
    }

    fn routine_fields(&self, fields: &Value, now: i64) -> Value {
        let mut entry = json!({});
        if let Ok(fields) = Routines::fields(fields, now, None) {
            fields.put_in(&mut entry);
        }
        entry
    }

    fn dispatch(&self, ws: &Arc<Workspace>, chat: &str, entry: &Value, trigger: &str, options: Value) -> bool {
        let extra = Extra { geofence: options.get("geofence").cloned(), ..Default::default() };
        self.parts().is_some_and(|p| matches!(p.routines.dispatch(ws, chat, entry, trigger, &extra), Ok(Some(_))))
    }

    fn zoned_time(&self, date: &str, time: &str, zone: &str) -> Option<i64> {
        bk_routines::cadence::zoned_time(&Value::from(date), &Value::from(time), zone).ok()
    }

    fn main_chat(&self, state: &mut State, bot: &str, person: &str) -> Result<String> {
        bk_prefs::bots::main_chat(state, bot, person)
    }

    fn create_chat(&self, state: &mut State, bot: &str, title: &str, by: Option<&str>) -> Result<String> {
        bk_core::rules::bot(state, bot)?;
        let chat = new_chat(bot, title, now_ms(), by);
        let id = chat.id.clone();
        state.add_chat(chat);
        Ok(id)
    }

    fn invited(&self, state: &State, chat: &str) -> bool {
        self.ws.upgrade().is_none_or(|ws| !ws.people(state).chat(chat).invited.is_empty())
    }

    fn in_chat(&self, state: &State, chat: &str, person: &str) -> bool {
        self.ws.upgrade().is_some_and(|ws| ws.people(state).in_chat(chat, person))
    }

    fn private_chat_of(&self, state: &State, chat: &Chat, person: &str) -> bool {
        self.ws.upgrade().is_some_and(|ws| ws.people(state).is_private_chat_of(chat, person))
    }

    fn owner_only_chat(&self, state: &State, chat: &Chat) -> bool {
        self.ws.upgrade().is_some_and(|ws| ws.people(state).is_owner_only(chat))
    }

    fn private_board_item(&self, state: &State, item: &Value) -> bool {
        self.board.is_private(state, item)
    }

    fn feed_brief(&self, state: &State, person: &str) -> String {
        bk_spaces::board::get_feed_brief(state, person).text("text").unwrap_or_default().to_owned()
    }

    fn feed_taste(&self, bot: &str) -> String {
        self.ws.upgrade().map(|ws| bk_upkeep::feed::read_feed_taste(ws.dir(), bot)).unwrap_or_default()
    }

    fn hill_climber_enabled(&self, state: &State, bot: &str) -> bool {
        self.learning.upgrade().is_some_and(|learning| learning.climber.enabled(state, bot))
    }

    fn matter_delivery(&self, run: &str, bot: &str) -> Option<Option<(Value, Value)>> {
        self.following.get().and_then(Weak::upgrade)?.delivered(run, bot)
    }

    fn learning_policy(&self) -> Option<i64> {
        let learning = self.learning.upgrade()?;
        learning.policy.enabled().then(|| learning.policy.epoch())
    }

    fn requests(&self) -> Vec<Value> {
        self.ws.upgrade().map(|ws| ws.asks.views()).unwrap_or_default()
    }

    /// The host fetches headlines itself (`crate::feed::install`).
    fn has_feed(&self) -> bool {
        true
    }

    fn memory_entries(&self, state: &State, bot: &str) -> Vec<String> {
        self.ws.upgrade().and_then(|ws| Memory::new(&Live::new(&ws, state), &Reading).entries(bot).ok()).unwrap_or_default()
    }

    fn bank_entries(&self, state: &State, bot: &str) -> Vec<String> {
        let Some(ws) = self.ws.upgrade() else { return Vec::new() };
        let ground = Live::new(&ws, state);
        read_all_bank_entries(ws.dir())
            .iter()
            .filter(|entry| is_live_entry(entry) && can_bot_see_entry(&ground, bot, entry))
            .filter_map(|entry| entry.text("text").map(str::to_owned))
            .collect()
    }

    fn working_notes(&self, state: &State, bot: &str) -> Vec<Value> {
        let (Some(ws), Some(bot)) = (self.ws.upgrade(), state.bot(bot)) else { return Vec::new() };
        let facts = Facts::new(state, Some(bot));
        let mine: Vec<&Value> =
            facts.tasks.iter().filter(|task| !matches!(task.text("status"), Some("archived" | "done")) && facts.own(&bot.id, task)).collect();
        let task_ids: Vec<String> = mine.iter().filter_map(|task| task.text("id").map(str::to_owned)).collect();
        let mut project_ids: Vec<String> = Vec::new();
        let people = ws.people(state);
        let of_chats = state.chats().iter().filter(|chat| {
            chat.bot_id == bot.id
                && !chat.is_archived()
                && !chat.extra.truthy("temporary")
                && chat.created_by.is_none()
                && people.chat(&chat.id).invited.is_empty()
        });
        for id in mine.iter().filter_map(|task| task.text("projectId")).chain(of_chats.filter_map(|chat| chat.project_id.as_deref())) {
            if !id.is_empty() && !project_ids.iter().any(|known| known == id) {
                project_ids.push(id.to_owned());
            }
        }
        if task_ids.is_empty() && project_ids.is_empty() {
            return Vec::new();
        }
        let scope = Filter { task_ids, project_ids, ..Filter::default() };
        let allowed =
            |note: &Value| facts.reads(&bot.id, note, &NoteScope::default(), &facts.linked(None)) && !note.text("text").is_some_and(is_precise_location_text);
        let page = Notes::new().page(&ws, &facts, &scope, &json!({"limit": 8}), &allowed);
        page.ok().and_then(|page| page.get("notes").and_then(Value::as_array).cloned()).unwrap_or_default()
    }

    fn tool_enabled(&self, state: &State, bot: &str, chat: Option<&str>, tool: &str) -> bool {
        let Some(ws) = self.ws.upgrade() else { return false };
        let none = Chat { bot_id: bot.to_owned(), ..Chat::default() };
        let chat = chat.and_then(|id| state.chat(id)).unwrap_or(&none);
        let mut run = Run::default();
        run.extra.put("proactive", true);
        let task = Task::none();
        let scene = Scene::new(&ws, state, chat, Some(&run), &task);
        let reads = Reads { data: &self.tools, state };
        matches!(policy_for(&scene, &reads, bot, tool, None, None, None, &|_| None), "always" | "deferred")
    }

    fn cheap_model(&self, choice: &Value, models: &[Value]) -> Value {
        bk_learning::text::cheap_model(choice, models)
    }

    fn resolve_choice(&self, state: &State, choice: &Value) -> Value {
        self.ws.upgrade().and_then(|ws| ws.router().resolve(state, choice, None)).unwrap_or_else(|| choice.clone())
    }

    fn run_api_cost(&self, run: &Run) -> f64 {
        bk_models::usage::run_api_cost(run).unwrap_or(0.0)
    }

    fn record_spend(&self, bot: &str, cost: f64, at: i64) {
        let Some(upkeep) = self.upkeep.get().and_then(Weak::upgrade) else { return };
        let bot = bot.to_owned();
        // Asked while the state is held, and the spend is added up from it: it follows once that is let go.
        std::thread::spawn(move || {
            if let Err(error) = upkeep.record_spend(Some(&bot), cost, at) {
                tracing::warn!("a proactive check's spend was not kept: {error}");
            }
        });
    }

    fn sources_key(&self, state: &State, _bot: &str) -> Value {
        let servers = state.key("mcpServers").as_array().cloned().unwrap_or_default();
        servers.iter().map(|s| json!([s.at("id"), s.at("enabled"), s.at("backgroundSync"), s.at("recordTypes")])).collect()
    }
}

/// What learning hears of a message that answers something a bot sent on its own: the example of that delivery
/// takes what became of its matter.
pub struct Answers {
    ws: Weak<Workspace>,
    to: OnceLock<(Weak<Following>, Weak<Agent>)>,
}

impl Answers {
    pub fn new(ws: &Arc<Workspace>) -> Arc<Self> {
        Arc::new(Self { ws: Arc::downgrade(ws), to: OnceLock::new() })
    }

    pub fn connect(&self, following: &Arc<Following>, agent: &Arc<Agent>) {
        let _ = self.to.set((Arc::downgrade(following), Arc::downgrade(agent)));
    }
}

impl Replies for Answers {
    fn link_reply(&self, ws: &Workspace, state: &State, chat: &str, message: usize, bot: &str) {
        let Some((following, agent)) = self.to.get() else { return };
        let (Some(following), Some(agent), Some(chat)) = (following.upgrade(), agent.upgrade(), state.chat(chat)) else { return };
        let Some(delivery) = following.answered(chat, message, ws.people(state).is_owner_only(chat)) else { return };
        let (Some(ws), bot) = (self.ws.upgrade(), bot.to_owned()) else { return };
        // The state is held here: the learner writes once it is let go.
        std::thread::spawn(move || agent.link_reply(&mut ws.write(), &bot, &delivery));
    }
}

pub struct Checks {
    ws: Weak<Workspace>,
    owner: Arc<Proactively>,
    feed: Option<Arc<bk_upkeep::feed::FeedDiscovery>>,
}

impl Checks {
    pub fn new(ws: &Arc<Workspace>, owner: &Arc<Proactively>) -> Self {
        Self { ws: Arc::downgrade(ws), owner: owner.clone(), feed: None }
    }

    pub fn with_feed(mut self, feed: Arc<bk_upkeep::feed::FeedDiscovery>) -> Self {
        self.feed = Some(feed);
        self
    }

    pub fn for_delivery(&self, run: &str) -> Option<Value> {
        self.owner.check_for_delivery(run)
    }
}

#[async_trait]
impl Proactive for Checks {
    fn refresh_feed(&self, ws: &Arc<Workspace>, chat: &str, trigger: &str) {
        if let Some(feed) = &self.feed
            && let Some(chat) = ws.read().chat(chat)
        {
            feed.begin_refresh(chat, trigger);
        }
    }

    fn sync_due(&self, ws: &Arc<Workspace>, now: i64) {
        let agent = &self.owner.agent;
        if !agent.in_step(ws, &ws.read()) {
            let mut state = ws.write();
            if !agent.in_step(ws, &state) {
                agent.sync(ws, &mut state, now);
            }
        }
    }

    fn monitoring(&self, ws: &Workspace, state: &State) -> bool {
        let agent = &self.owner.agent;
        agent.master(state)
            && state
                .settings()
                .at("proactive")
                .object("bots")
                .into_iter()
                .flatten()
                .any(|(bot, config)| config.object("people").into_iter().flatten().any(|(id, _)| agent.active(ws, state, bot, id)))
    }

    fn wake(&self, ws: &Arc<Workspace>, bot: &str, trigger: &str, now: i64, person: &str, extra: &Value) -> Option<Value> {
        self.owner.agent.wake(ws, bot, trigger, now, person, extra)
    }

    fn skip_wake(&self, ws: &Arc<Workspace>, bot: &str, person: &str, trigger: &str, now: i64, why: &str) {
        self.owner.agent.skip_wake(ws, bot, person, trigger, now, why);
    }

    fn schedule_opening(&self, ws: &Arc<Workspace>, bot: &str, chat: &str, now: i64) {
        self.owner.agent.schedule_opening(ws, &mut ws.write(), bot, chat, now);
    }

    fn delivery_allowed(&self, state: &mut State, bot: &str, person: &str, run: &str) -> bool {
        self.ws.upgrade().is_some_and(|ws| self.owner.agent.authorize_delivery(&ws, state, bot, person, run))
    }

    fn current(&self, state: &State, chat: &Chat, person: &str) -> bool {
        self.ws.upgrade().is_some_and(|ws| self.owner.agent.current(&ws, state, chat, person, now_ms()))
    }

    fn chat_target(&self, _: &Arc<Workspace>, state: &mut State, bot: &str, person: &str) -> Option<String> {
        self.owner.agent.chat_target(state, bot, person).ok()
    }

    fn alert_of(&self, _: &State, run: &str, check: Option<&Value>) -> Value {
        self.owner.agent.alert_of(&json!({"id":run}), check)
    }

    fn receipt(&self, state: &mut State, bot: &str, person: &str, keys: &Value, at: i64) {
        let keys: Vec<String> = keys.as_array().into_iter().flatten().filter_map(|key| key.as_str().map(str::to_owned)).collect();
        self.owner.agent.receipt(state, bot, person, &keys, at);
    }

    fn routine_switched(&self, ws: &Arc<Workspace>, state: &mut State, chat: &str, enabled: bool) {
        self.owner.agent.routine_switched(ws, state, chat, enabled);
    }

    fn routine_removed(&self, _: &Arc<Workspace>, state: &mut State, chat: &str) {
        self.owner.agent.routine_removed(state, chat);
    }

    fn scope<'a>(&'a self, ws: &'a Workspace, state: &'a State, person: &'a str) -> Scope<'a> {
        let scope = std::rc::Rc::new(self.owner.agent.scope(ws, state, person));
        let requests = scope.clone();
        Scope { request: Box::new(move |r| requests.request(r)), run: Box::new(move |run| scope.theirs(&run.chat_id)) }
    }

    fn told(&self, ws: &Arc<Workspace>, person: &str, now: i64) -> Vec<String> {
        self.owner.agent.told(&mut ws.write(), person, now).into_iter().collect()
    }

    fn watching(&self, ws: &Arc<Workspace>, person: &str, kind: &str) -> Option<i64> {
        Some(self.owner.agent.watching(ws, &ws.read(), person, kind))
    }

    async fn on_geofence(&self, ws: &Arc<Workspace>, event: &Value) -> Value {
        self.owner.agent.on_geofence(ws, event)
    }

    fn eligible(&self, _: &State, person: &str, bot: &str) -> bool {
        self.ws.upgrade().is_some_and(|ws| self.owner.agent.eligible(&ws, person, bot))
    }
}
