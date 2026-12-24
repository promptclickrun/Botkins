//! The provider sessions behind a chat, so they can be deleted with it.
//!
//! Follows `holderSessions` of providers/sessions.mjs, `conversations` of link/main-chat.mjs,
//! `memberSessionId` of groups.mjs and `helperSessionId` of teamwork.mjs, and `deleteSessions` of
//! agents.mjs.

use std::collections::HashSet;

use bk_base::{Json, Map, Value};
use bk_state::{Chat, Doc};

use crate::neighbours::Session;

/// The session a member of a group chat keeps. A bot that came to a channel later has one of its own.
pub fn member_session_id(chat: &Value, bot: &str) -> String {
    let own = chat.at("members").at(bot).filled("sessionId").filter(|_| chat.truthy("topicChannel"));
    own.map_or_else(|| format!("{}-{bot}", chat.text("id").unwrap_or_default()), str::to_owned)
}

/// The session a teammate keeps for one chat. A session id of the chat's own, even an empty one,
/// is used as it is.
pub fn helper_session_id(chat: &Value, bot: &str) -> String {
    let base = chat.text("sessionId").or_else(|| chat.text("id")).unwrap_or_default();
    format!("{base}-team-{bot}")
}

/// A chat as one object, with its messages left out.
pub fn chat_value(chat: &Chat) -> Value {
    Value::Object(chat.to_map())
}

/// The chat, then the forks it saved, each as the chat with the fork's own fields over it.
pub fn conversations(chat: &Value) -> Vec<Value> {
    let mut all = vec![chat.clone()];
    if let Some(forks) = chat.at("savedForks").as_object() {
        for fork in forks.values() {
            let mut map = Map::new();
            map.insert("id".into(), chat.at("id").clone());
            map.insert("botId".into(), chat.at("botId").clone());
            if let Some(fork) = fork.as_object() {
                map.extend(fork.iter().map(|(key, value)| (key.clone(), value.clone())));
            }
            all.push(Value::Object(map));
        }
    }
    all
}

/// The fewest bots with which a chat goes on: a topic channel keeps one.
pub fn group_minimum(chat: &Value) -> usize {
    if chat.truthy("topicChannel") { 1 } else { 2 }
}

/// Whether a conversation is a group chat.
pub fn is_group(chat: &Value) -> bool {
    chat.truthy("projectChat") || chat.at("botIds").as_array().is_some_and(|bots| bots.len() >= group_minimum(chat))
}

/// Every `(session id, provider)` tracked on a holder across all harnesses.
pub fn holder_sessions(holder: &Value, default_session: &str, default_provider: &str) -> Vec<(String, String)> {
    let mut out = Vec::new();
    let mut seen = HashSet::new();
    let mut add = |out: &mut Vec<(String, String)>, id: String, provider: String| {
        if seen.insert((provider.clone(), id.clone())) {
            out.push((id, provider));
        }
    };
    if let Some(sessions) = holder.at("sessions").as_object() {
        for (provider, entry) in sessions {
            let id = entry.filled("ref").unwrap_or(default_session);
            add(&mut out, id.to_owned(), provider.clone());
        }
    }
    if holder.truthy("established") {
        let provider = holder.text("sessionProvider").unwrap_or(default_provider);
        let id = holder.text("sessionId").unwrap_or(default_session);
        add(&mut out, id.to_owned(), provider.to_owned());
    }
    // A teammate's warm sessions on models the Botkins Router picked for it each keep their own
    // session id, so deleting the holder deletes them too.
    if let Some(routes) = holder.at("routes").as_object() {
        for route in routes.values() {
            let Some(id) = route.filled("sessionId") else { continue };
            for (id, provider) in holder_sessions(route, id, default_provider) {
                add(&mut out, id, provider);
            }
        }
    }
    out
}

/// The sessions of chats that are deleted: the chat's own, a group's members', and its teammates'.
pub fn sessions_of(chats: &[Value], default_provider: &str) -> Vec<Session> {
    let mut sessions = Vec::new();
    for chat in chats.iter().flat_map(conversations) {
        let id = chat.text("id").unwrap_or_default();
        if is_group(&chat) {
            for (bot, member) in chat.at("members").as_object().into_iter().flatten() {
                sessions.extend(holder_sessions(member, &member_session_id(&chat, bot), default_provider));
            }
        } else {
            let own = chat.text("sessionId").unwrap_or(id);
            sessions.extend(holder_sessions(&chat, own, default_provider));
        }
        for (bot, helper) in chat.at("helpers").as_object().into_iter().flatten() {
            sessions.extend(holder_sessions(helper, &helper_session_id(&chat, bot), default_provider));
        }
    }
    sessions.into_iter().map(|(id, provider)| (id, Some(provider))).collect()
}

#[cfg(test)]
mod tests {
    use bk_base::json;

    use super::*;

    #[test]
    fn a_holder_lists_each_session_once_with_its_provider() {
        let holder = json!({
            "sessions": {"copilot": {"ref": "a"}, "botkins": {}},
            "established": true, "sessionProvider": "copilot", "sessionId": "a",
            "routes": {"fast": {"sessionId": "r", "established": true}},
        });
        let found = holder_sessions(&holder, "chat-1", "botkins");
        assert_eq!(found, [("a".into(), "copilot".into()), ("chat-1".into(), "botkins".into()), ("r".into(), "botkins".into())]);
    }

    #[test]
    fn a_saved_fork_is_a_chat_of_its_own_with_the_chats_id() {
        let chat = json!({"id": "c", "botId": "b", "savedForks": {"x": {"sessionId": "s", "established": true}}});
        let all = conversations(&chat);
        assert_eq!(all.len(), 2);
        assert_eq!(all[1].text("id"), Some("c"));
        assert_eq!(sessions_of(&[chat], "botkins"), [("s".to_owned(), Some("botkins".to_owned()))]);
    }
}
