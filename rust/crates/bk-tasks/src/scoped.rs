//! Scoped chats: one long-lived chat per (bot, work item), where the work item is a task, an Epic or a project.
//!
//! Follows desktop/desktop/scoped-chats.mjs. A scoped chat is an ordinary chat with `scope: { kind, id }`.

use bk_base::{Error, Json, Result, js, json, now_ms, uuid};
use bk_state::Chat;

use crate::cx::Cx;

/// What a scoped chat may be for.
pub const SCOPE_KINDS: [&str; 3] = ["task", "epic", "project"];

fn title_prefix(kind: &str) -> &'static str {
    match kind {
        "task" => "Review · ",
        "epic" => "Epic · ",
        _ => "Project · ",
    }
}

/// Whether a chat is the given bot's chat for the given scope.
pub fn in_scope(chat: &Chat, bot: &str, kind: &str, id: &str) -> bool {
    chat.bot_id == bot && chat.extra.at("scope").text("kind") == Some(kind) && chat.extra.at("scope").text("id") == Some(id) && chat.archived != Some(true)
}

impl Cx<'_> {
    /// A chat made like `createChat`: first in the list, with no messages and no session yet.
    pub fn create_chat(&mut self, bot: &str, title: &str, created_by: Option<&str>) -> Result<String> {
        if !self.is_bot(bot) {
            return Err(Error::new("Unknown bot"));
        }
        let now = now_ms();
        let chat = Chat {
            id: uuid(),
            bot_id: bot.to_owned(),
            created_by: created_by.map(str::to_owned),
            title: Some(title.to_owned()),
            time: now,
            created_at: Some(now),
            established: Some(false),
            ..Default::default()
        };
        let id = chat.id.clone();
        self.st.add_chat(chat);
        Ok(id)
    }

    /// The bot's chat for a scope, when it has one. `legacy` is a chat made before scopes, adopted when it is the bot's.
    pub fn find_scoped_chat(&mut self, bot: &str, kind: &str, id: &str, legacy: Option<&str>) -> Option<String> {
        if let Some(found) = self.st.chats().iter().find(|c| in_scope(c, bot, kind, id)) {
            return Some(found.id.clone());
        }
        let old = legacy.filter(|old| !old.is_empty())?;
        let adopt = self.st.chat(old).is_some_and(|c| c.bot_id == bot && !c.extra.truthy("scope") && c.archived != Some(true));
        if !adopt {
            return None;
        }
        let chat = self.st.chat_mut(old)?;
        chat.extra.insert("scope".into(), json!({"kind": kind, "id": id}));
        Some(old.to_owned())
    }

    /// The bot's chat for the scope, made the first time it is asked for. `title` names the work item.
    pub fn scoped_chat(&mut self, bot: &str, kind: &str, id: &str, title: &str, legacy: Option<&str>) -> Result<String> {
        if !SCOPE_KINDS.contains(&kind) || id.is_empty() {
            return Err(Error::new("Choose a task, Epic or project."));
        }
        if let Some(found) = self.find_scoped_chat(bot, kind, id, legacy) {
            return Ok(found);
        }
        let chat = self.create_chat(bot, &format!("{}{}", title_prefix(kind), js::head(title, 70)), None)?;
        if let Some(held) = self.st.chat_mut(&chat) {
            held.extra.insert("scope".into(), json!({"kind": kind, "id": id}));
        }
        Ok(chat)
    }
}
