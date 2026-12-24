//! Channels: a conversation about one topic that goes on, with one bot or up to six. Its first bot is
//! the Lead. A channel is a group chat in every other way (see [`crate::group`]).
//!
//! Follows `createTopicChannel` and `updateTopicChannel` of desktop/desktop/workspace.mjs, and
//! `topicChannelFields` of groups.mjs.

use std::sync::Arc;

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, refuse, uuid};
use bk_core::{Workspace, queued, rules};
use bk_state::{Bot, Chat, State};

use crate::{TurnEngine, chats::new_chat, commands::held_sessions, send::may_use_bot};

/// What a channel is made of, checked as a whole.
struct Fields {
    bots: Vec<String>,
    title: String,
    purpose: String,
    members: Map,
}

impl Fields {
    /// `now` is the channel that is changed, `creator` who made or makes it.
    fn read(ws: &Workspace, state: &State, bots: &Value, title: &Value, purpose: &Value, now: Option<&Chat>, creator: Option<&str>) -> Result<Self> {
        // One that isn't given at all is an empty one.
        let purpose = if purpose.is_null() { &json!("") } else { purpose };
        bk_talk::groups::validate_topic_channel(bots, title, purpose)?;
        let chosen: Vec<&Bot> = bots.as_array().into_iter().flatten().map(|id| rules::bot(state, id.as_str().unwrap_or("\u{0}"))).collect::<Result<_>>()?;
        let team = ws.team();
        let author = json!({"memberId": creator});
        if chosen.iter().any(|bot| bot.hidden == Some(true) || !may_use_bot(&team, author.as_object(), &bot.id)) {
            refuse!("Choose agents that are available to the channel creator.");
        }
        if let Some(now) = now {
            rules::assert_access(state, now, chosen.clone())?;
        }
        // A bot that stays keeps its session and what it has read, also when the Lead changes. One that
        // comes gets a session of its own, so that leaving and coming back at once meets no cleanup.
        let member = |bot: &Bot| match now {
            Some(now) => Some(now.extra.at("members").at(&bot.id))
                .filter(|member| !member.is_null())
                .cloned()
                .unwrap_or_else(|| json!({"seen": 0, "established": false, "sessionId": format!("{}-{}", uuid(), bot.id)})),
            None => json!({"seen": 0, "established": false}),
        };
        Ok(Self {
            members: chosen.iter().map(|bot| (bot.id.clone(), member(bot))).collect(),
            bots: chosen.into_iter().map(|bot| bot.id.clone()).collect(),
            title: title.as_str().map(js::trim).unwrap_or_default().to_owned(),
            purpose: purpose.as_str().map(js::trim).unwrap_or_default().to_owned(),
        })
    }

    fn put(self, chat: &mut Chat) {
        chat.bot_id = self.bots.first().cloned().unwrap_or_default();
        chat.bot_ids = Some(self.bots);
        chat.title = Some(self.title);
        chat.extra.put("titleSet", true);
        chat.extra.put("topicChannel", json!({"purpose": self.purpose}));
        chat.extra.put("members", Value::Object(self.members));
    }
}

impl TurnEngine {
    /// Makes a channel. `creator` is the team member who does, or nothing for the owner. Gives its id.
    pub fn create_topic_channel(&self, ws: &Workspace, bots: &Value, title: &Value, purpose: &Value, creator: Option<&str>) -> Result<String> {
        let mut state = ws.write();
        let fields = Fields::read(ws, &state, bots, title, purpose, None, creator)?;
        let id = new_chat(&mut state, &fields.bots[0], &fields.title)?;
        if let Some(chat) = state.chat_mut(&id) {
            chat.created_by = creator.filter(|creator| !creator.is_empty()).map(str::to_owned);
            fields.put(chat);
        }
        Ok(id)
    }

    /// Changes a channel's bots, name and purpose at once, and keeps what was said in it. Gives its id.
    pub fn update_topic_channel(self: &Arc<Self>, ws: &Arc<Workspace>, id: &str, bots: &Value, title: &Value, purpose: &Value) -> Result<String> {
        let (left, sessions) = {
            let mut state = ws.write();
            let chat = rules::chat(&state, id)?;
            if !chat.extra.truthy("topicChannel") {
                refuse!("Choose a topic channel to edit.");
            }
            let working = || state.runs().iter().any(|run| run.chat_id == id && run.is_working());
            let asks = || ws.asks.views().iter().any(|view| view.text("chatId") == Some(id));
            if self.is_busy(ws, id) || !queued(&state, id).is_empty() || working() || asks() {
                refuse!("Finish the reply, waiting messages and questions before editing this channel.");
            }
            let fields = Fields::read(ws, &state, bots, title, purpose, Some(chat), chat.created_by.as_deref())?;
            let left: Vec<String> = chat.bot_ids.iter().flatten().filter(|bot| !fields.bots.contains(bot)).cloned().collect();
            let mut sessions = Vec::new();
            for bot in &left {
                held_sessions(chat.extra.at("members").at(bot), &rules::member_session(chat, bot), &mut sessions);
            }
            let chat = state.chat_mut(id).ok_or_else(|| Error::new("Unknown chat"))?;
            fields.put(chat);
            rules::channel_synced(&mut state, id);
            (left, sessions)
        };
        if !left.is_empty() {
            self.prompts
                .lock()
                .forget(&|record| record.text("chatId") == Some(id) && record.text("botId").is_some_and(|bot| left.iter().any(|left| left == bot)));
            for feature in ws.every_feature() {
                feature.access_changed(ws);
            }
            self.delete_sessions(sessions);
        }
        Ok(id.to_owned())
    }

    /// Bots were taken out of a project's conversation: what their sessions were told is forgotten and the sessions are
    /// deleted. Each record is a member's own, with the id its session has when the record names none.
    pub fn members_left(&self, chat: &str, bots: &[String], records: &[(Value, String)]) {
        let mut sessions = Vec::new();
        for (record, own) in records {
            held_sessions(record, own, &mut sessions);
        }
        self.prompts
            .lock()
            .forget(&|record| record.text("chatId") == Some(chat) && record.text("botId").is_some_and(|bot| bots.iter().any(|left| left == bot)));
        self.delete_sessions(sessions);
    }
}
