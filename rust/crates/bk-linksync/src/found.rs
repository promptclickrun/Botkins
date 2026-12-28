//! What a call names, as the team's rules look at it.
//!
//! The rules read documents. The workspace holds typed rows, so a thing becomes a document when it
//! is asked for, and stays for as long as the call is looked at.

use std::sync::Arc;

use bk_base::{Json, Map, Value};
use bk_core::Workspace;
use bk_engine::TurnEngine;
use bk_state::{Doc, Docs, State};
use bk_team::lookups::Lookups;
use typed_arena::Arena;

pub(crate) struct Found<'a> {
    pub ws: &'a Arc<Workspace>,
    pub engine: &'a TurnEngine,
    pub state: &'a State,
    /// "phone", "desktop", "gadget" or "browser".
    pub kind: Option<&'a str>,
    /// Who calls: "owner", or a member's id.
    pub person: &'a str,
    pub made: Arena<Value>,
    /// The whole list, for a call that reads a file.
    pub projects: std::cell::OnceCell<Vec<Value>>,
}

impl<'a> Found<'a> {
    pub fn new(ws: &'a Arc<Workspace>, engine: &'a TurnEngine, state: &'a State, kind: Option<&'a str>, person: &'a str) -> Self {
        Self { ws, engine, state, kind, person, made: Arena::new(), projects: std::cell::OnceCell::new() }
    }

    fn doc(&self, docs: Docs, id: &str) -> Option<&Value> {
        self.state.docs(docs).iter().find(|doc| doc.text("id") == Some(id))
    }

    /// One of a list that a feature shows, or that the state keeps under this name.
    fn shown(&self, name: &str, id: &str) -> Option<Value> {
        let field = self.ws.registry().shown().iter().find(|field| field.name == name);
        let list = field.map_or_else(|| self.state.key(name).clone(), |field| (field.make)(self.ws, self.state));
        list.as_array()?.iter().find(|item| item.text("id") == Some(id)).cloned()
    }

    fn make(&self, kind: &str, id: &str) -> Option<Value> {
        let state = self.state;
        match kind {
            "bot" => state.bot(id).map(|bot| Value::Object(bot.to_map())),
            "chat" => state.chat(id).map(|chat| Value::Object(self.engine.chat_shown(self.ws, state, chat))),
            "run" => state.run(id).map(|run| self.engine.run_shown(self.ws, run)),
            "request" => self.ws.asks.visible(self.ws, state).into_iter().find(|ask| ask.text("id") == Some(id)),
            "scriptCommand" => state.key("skills").at("scripts").as_object()?.contains_key(id).then_some(Value::Bool(true)),
            "mcpServer" => self.shown("mcpServers", id),
            "card" => self.shown("board", id),
            "botBundle" => bk_prefs::template_bundle::current_bot_bundle(state.bot(id)?, state.chats(), self.person).ok().flatten(),
            _ => None,
        }
    }
}

impl Lookups for Found<'_> {
    fn browser(&self) -> bool {
        self.kind == Some("browser")
    }

    fn gadget(&self) -> bool {
        self.kind == Some("gadget")
    }

    fn has(&self, _kind: &str) -> bool {
        true
    }

    fn get(&self, kind: &str, key: Option<&Value>) -> Option<&Value> {
        let id = key?.as_str()?;
        let docs = match kind {
            "task" => Docs::Tasks,
            "project" => Docs::Projects,
            "space" => Docs::Spaces,
            "panel" => Docs::Panels,
            "workflow" => Docs::Workflows,
            "workflowRun" => Docs::WorkflowRuns,
            _ => return self.make(kind, id).map(|found| &*self.made.alloc(found)),
        };
        self.doc(docs, id)
    }

    fn projects(&self) -> Option<&[Value]> {
        Some(self.projects.get_or_init(|| self.state.docs(Docs::Projects).to_vec()))
    }
}

/// The parts of the state that tell a bot's or a person's mark from an outside agent's.
pub(crate) fn names(state: &State, team: &Value) -> Value {
    let mut known = Map::new();
    known.insert("bots".into(), state.bots().iter().map(|bot| Value::Object(bot.to_map())).collect());
    known.insert("tasks".into(), state.docs(Docs::Tasks).to_vec().into());
    known.insert("team".into(), team.clone());
    Value::Object(known)
}
