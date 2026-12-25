//! The board outlives an individual check. Its dependencies come back through weak references.
use std::sync::{Arc, OnceLock, Weak};

use bk_base::{Error, Json, Result, Value};
use bk_core::{BoxFuture, Workspace};
use bk_engine::TurnEngine;
use bk_learning::climber::Climber;
use bk_proactive::agent::Agent;
use bk_spaces::hooks::{Alone, Hooks, Returning};
use bk_state::State;
use bk_tools::tools::Tools;
use bk_upkeep::{feed::FeedHooks, runner::Upkeep};

/// What the owner's own window does with spaces goes through the link, as a device's calls do.
pub trait LinkSide: Send + Sync {
    /// `spaces.read`'s answer as the owner is sent it.
    fn content(&self, ws: &Arc<Workspace>, answer: Value) -> Value;
    /// A space the owner made starts pinned for them.
    fn made(&self, id: &str);
    /// A deleted space's sharing goes.
    fn removed(&self, id: &str);
    /// A panel that became a page of its own takes the sharing of the space it came from.
    fn inherited(&self, from: &str, to: &str);
    /// Tells the alerts what a person did. False when there is nothing to tell it on.
    fn event(&self, event: &Value) -> bool;
}

/// What else a space's work reaches into.
struct Work {
    ws: Weak<Workspace>,
    engine: Weak<TurnEngine>,
    scopes: Weak<Tools>,
    climber: Weak<Climber>,
}

#[derive(Default)]
pub struct SpaceHooks {
    agent: OnceLock<Weak<Agent>>,
    runner: OnceLock<Weak<Upkeep>>,
    work: OnceLock<Work>,
    link: OnceLock<Box<dyn LinkSide>>,
}

impl SpaceHooks {
    pub fn connect(&self, agent: &Arc<Agent>, runner: &Arc<Upkeep>) {
        let _ = self.agent.set(Arc::downgrade(agent));
        let _ = self.runner.set(Arc::downgrade(runner));
    }

    /// The chats a space takes with it, its tool scopes and the learned skills an idea offers.
    pub fn connect_work(&self, ws: &Arc<Workspace>, engine: &Arc<TurnEngine>, scopes: &Arc<Tools>, climber: &Arc<Climber>) {
        let _ =
            self.work.set(Work { ws: Arc::downgrade(ws), engine: Arc::downgrade(engine), scopes: Arc::downgrade(scopes), climber: Arc::downgrade(climber) });
    }

    pub fn connect_link(&self, link: impl LinkSide + 'static) {
        let _ = self.link.set(Box::new(link));
    }

    fn feed(&self) -> Option<FeedHooks> {
        self.runner.get()?.upgrade().map(|upkeep| FeedHooks { upkeep })
    }
}

impl Hooks for SpaceHooks {
    fn space_content(&self, ws: &Arc<Workspace>, answer: Value) -> Value {
        match self.link.get() {
            Some(link) => link.content(ws, answer),
            None => answer,
        }
    }

    fn space_made(&self, _: &Arc<Workspace>, id: &str) {
        if let Some(link) = self.link.get() {
            link.made(id);
        }
    }

    fn space_removed(&self, _: &Arc<Workspace>, id: &str) {
        if let Some(link) = self.link.get() {
            link.removed(id);
        }
    }

    fn space_inherited(&self, _: &Arc<Workspace>, from: &str, to: &str) {
        if let Some(link) = self.link.get() {
            link.inherited(from, to);
        }
    }

    fn space_event(&self, event: &Value) -> bool {
        self.link.get().is_some_and(|link| link.event(event))
    }

    fn clear_space_tool_scopes(&self, state: &mut State, id: &str) {
        if let Some(tools) = self.work.get().and_then(|work| work.scopes.upgrade()) {
            tools.clear_space_tool_scopes(state, id);
        }
    }

    fn delete_chat(&self, ws: &Arc<Workspace>, chat: &str) -> BoxFuture<Result<()>> {
        let Some(engine) = self.work.get().and_then(|work| work.engine.upgrade()) else { return Alone.delete_chat(ws, chat) };
        let (ws, chat) = (ws.clone(), chat.to_owned());
        Box::pin(async move { engine.delete_chat(&ws, &chat).await })
    }

    fn watching_bots(&self, state: &State, person: &str) -> Vec<String> {
        let (Some(agent), Some(ws)) = (self.agent.get().and_then(Weak::upgrade), self.work.get().and_then(|work| work.ws.upgrade())) else {
            return Vec::new();
        };
        let watches = |bot: &str| state.settings().at("proactive").at("bots").at(bot).list("watch").iter().any(|kind| kind.as_str() == Some("context"));
        state.bots().iter().filter(|bot| watches(&bot.id) && agent.active(&ws, state, &bot.id, person)).map(|bot| bot.id.clone()).collect()
    }

    fn promote(&self, ws: &Arc<Workspace>, skill: &Value) -> Result<()> {
        let Some(climber) = self.work.get().and_then(|work| work.climber.upgrade()) else { return Ok(()) };
        climber.promote(ws, skill.text("botId").unwrap_or_default(), skill.text("name").unwrap_or_default()).map(drop)
    }

    fn queue_brief_check(&self, ws: &Arc<Workspace>, state: &State, person: &str) -> bool {
        self.agent.get().and_then(Weak::upgrade).is_some_and(|a| a.queue_brief_check_in(ws, state, person))
    }

    fn learning_enabled(&self) -> bool {
        self.feed().is_some_and(|f| f.learning_enabled())
    }

    fn private_board_item(&self, state: &State, item: &Value) -> bool {
        self.feed().is_some_and(|f| f.private_board_item(state, item))
    }

    fn record_board_rating(&self, state: &State, item: &Value, person: &str) {
        if let Some(feed) = self.feed() {
            feed.record_board_rating(state, item, person);
        }
    }

    fn proactive_feedback(&self, ws: &Workspace, state: &mut State, bot: &str, run: &str, person: &str, rating: &Value) {
        if let Some(agent) = self.agent.get().and_then(Weak::upgrade) {
            agent.feedback(ws, state, bot, run, person, rating.as_str());
        }
    }

    fn returning(&self, state: &State, id: &str, now: i64, by: Option<&str>) -> Result<Box<dyn Returning>> {
        self.feed().ok_or_else(|| Error::new("Upkeep isn't available."))?.returning(state, id, now, by)
    }
}
