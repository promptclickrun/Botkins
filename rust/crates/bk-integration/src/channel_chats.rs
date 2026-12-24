//! A channel's conversation is edited where its sessions are kept: what `bk-projects` asks of the turn engine when a
//! channel's bots, name or purpose change (desktop/channel-work.mjs).

use std::sync::{Arc, Weak};

use bk_base::{Error, Result, Value};
use bk_core::Workspace;
use bk_engine::TurnEngine;
use bk_projects::others::Conversations;

pub struct ChannelChats(Weak<TurnEngine>);

impl ChannelChats {
    pub fn new(engine: &Arc<TurnEngine>) -> Arc<Self> {
        Arc::new(Self(Arc::downgrade(engine)))
    }
}

impl Conversations for ChannelChats {
    fn update_topic_channel(&self, ws: &Arc<Workspace>, chat: &str, bots: &Value, title: &Value, purpose: &Value) -> Result<()> {
        let engine = self.0.upgrade().ok_or_else(|| Error::new("Botkins is closing"))?;
        engine.update_topic_channel(ws, chat, bots, title, purpose).map(|_| ())
    }

    fn members_left(&self, _ws: &Arc<Workspace>, chat: &str, bots: &[String], records: Vec<(Value, String)>) {
        if let Some(engine) = self.0.upgrade() {
            engine.members_left(chat, bots, &records);
        }
    }
}
