//! What a conversation keeps of its session.
//!
//! A chat has one session, a group chat one for each member, and a bot that helps in another's chat
//! keeps one there too. What is kept is the same: the session's id, how far it has read, and what it
//! has to be told before it goes on. A chat from an earlier version names the program that ran it,
//! which was another harness perhaps: this one then hears what it missed.
//!
//! Follows desktop/desktop/providers/sessions.mjs and the session half of `openSession`.

use std::sync::Arc;

use bk_base::{Json, JsonMut, Map, Value, json};
use bk_state::{Chat, Message, State};
use bk_teamwork::port;

/// The harness's name in what chats and runs keep.
pub(crate) const HARNESS: &str = "botkins";

/// Whose session it is.
#[derive(Clone, Debug)]
pub(crate) enum Holder {
    /// The chat's own.
    Chat,
    /// A member's of a group chat.
    Member(String),
    /// A bot's that helps in another's chat, wherever that is kept.
    Helper(Arc<port::Holder>),
    /// Nobody's: nothing of it is kept.
    Nothing,
}

/// The fields a chat keeps for its session, beside the ones that are typed.
const FIELDS: [&str; 6] = ["sessions", "sessionFolder", "forkContext", "restartSession", "routerCatchUp", "ompCatchUp"];

impl Holder {
    /// The session's id for a chat: its own when it has one, or the member's.
    pub(crate) fn session_id(&self, chat: &Chat) -> String {
        match self {
            Self::Chat | Self::Nothing => chat.session_id.clone().unwrap_or_else(|| chat.id.clone()),
            Self::Member(bot) => bk_core::rules::member_session(chat, bot),
            Self::Helper(holder) => holder.session_id.clone(),
        }
    }

    pub(crate) fn is_chat(&self) -> bool {
        matches!(self, Self::Chat)
    }

    /// Everything that is kept.
    pub(crate) fn kept(&self, state: &State, chat: &str) -> Map {
        match self {
            Self::Nothing => Map::new(),
            Self::Helper(holder) => holder.read(state).and_then(|record| record.as_object().cloned()).unwrap_or_default(),
            Self::Chat | Self::Member(_) => state.chat(chat).map(|chat| self.kept_in(chat)).unwrap_or_default(),
        }
    }

    fn kept_in(&self, chat: &Chat) -> Map {
        if let Self::Member(bot) = self {
            return chat.extra.at("members").object(bot).cloned().unwrap_or_else(new_member);
        }
        let mut kept = Map::new();
        for key in FIELDS {
            kept.set(key, chat.extra.has(key).then(|| chat.extra.at(key).clone()));
        }
        kept.set("sessionProvider", chat.session_provider.clone());
        kept.put("established", chat.established == Some(true));
        kept
    }

    pub(crate) fn keep(&self, state: &mut State, chat: &str, change: impl FnOnce(&mut Map)) {
        let before = self.kept(state, chat);
        let mut after = before.clone();
        change(&mut after);
        if after == before {
            return;
        }
        match self {
            Self::Nothing => {}
            Self::Helper(holder) => {
                holder.update(state, |record| *record = Value::Object(after));
            }
            Self::Member(bot) => {
                if let Some(chat) = state.chat_mut(chat) {
                    chat.extra.object_mut("members").put(bot, Value::Object(after));
                }
            }
            Self::Chat => {
                let Some(chat) = state.chat_mut(chat) else { return };
                for key in FIELDS {
                    chat.extra.set(key, after.has(key).then(|| after.at(key).clone()));
                }
                chat.session_provider = after.text("sessionProvider").map(str::to_owned);
                chat.established = Some(after.yes("established"));
            }
        }
    }

    /// The messages that belong to the conversation: a member's own, unless its session begins
    /// again and has to be told everything.
    pub(crate) fn has_said(&self, message: &Message) -> bool {
        match self {
            Self::Member(bot) => message.bot_id.as_deref() == Some(bot),
            _ => true,
        }
    }
}

fn new_member() -> Map {
    json!({"seen": 0, "established": false}).as_object().cloned().unwrap_or_default()
}

/// Brings what was kept before each harness had a record of its own up to date: `sessions` by
/// harness, from the one session a chat named. `read` is how far the session had read then.
pub(crate) fn up_to_date(kept: &mut Map, session_id: Option<&str>, read: usize) {
    if kept.has("sessions") && !kept.at("sessions").is_object() {
        kept.shift_remove("sessions");
    }
    let retired = kept.text("sessionProvider") == Some("omp");
    if kept.yes("established") && !retired {
        let harness = kept.filled("sessionProvider").unwrap_or("copilot").to_owned();
        if !kept.at("sessions").truthy(&harness) {
            let mut entry = Map::new();
            entry.set("ref", session_id.filter(|id| !id.is_empty()));
            entry.set("folder", kept.has("sessionFolder").then(|| kept.at("sessionFolder").clone()));
            entry.put("through", read);
            kept.object_mut("sessions").put(&harness, Value::Object(entry));
        }
    }
    let had = kept.at("sessions").has("omp");
    if had {
        kept.object_mut("sessions").shift_remove("omp");
    }
    if kept.at("sessions").as_object().is_some_and(Map::is_empty) {
        kept.shift_remove("sessions");
    }
    if retired || had {
        // Its turns are handed over once, as history.
        kept.put("ompCatchUp", true);
        if retired {
            for key in ["sessionProvider", "sessionFolder"] {
                kept.shift_remove(key);
            }
            kept.put("established", kept.has("sessions"));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_chat_of_an_earlier_version_gets_a_record_for_its_harness() {
        let mut kept = json!({"established": true, "sessionProvider": "pi", "sessionFolder": "/x"}).as_object().cloned().unwrap();
        up_to_date(&mut kept, Some("s1"), 4);
        assert_eq!(kept.at("sessions"), &json!({"pi": {"ref": "s1", "folder": "/x", "through": 4}}));
        let mut unnamed = json!({"established": true}).as_object().cloned().unwrap();
        up_to_date(&mut unnamed, None, 2);
        assert_eq!(unnamed.at("sessions"), &json!({"copilot": {"through": 2}}));
        let mut new = json!({"established": false}).as_object().cloned().unwrap();
        up_to_date(&mut new, None, 0);
        assert_eq!(Value::Object(new), json!({"established": false}));
    }

    #[test]
    fn a_retired_harness_hands_its_turns_over() {
        let mut kept =
            json!({"established": true, "sessionProvider": "omp", "sessionFolder": "/x", "sessions": {"omp": {"through": 3}}}).as_object().cloned().unwrap();
        up_to_date(&mut kept, None, 3);
        assert_eq!(Value::Object(kept), json!({"established": false, "ompCatchUp": true}));
    }

    #[test]
    fn a_members_session_is_kept_with_the_member() {
        let mut state = State::default();
        state.add_chat(Chat { id: "c".into(), ..Chat::default() });
        let holder = Holder::Member("b".into());
        holder.keep(&mut state, "c", |kept| kept.put("established", true));
        assert_eq!(state.chat("c").unwrap().extra.at("members"), &json!({"b": {"seen": 0, "established": true}}));
        assert_eq!(holder.session_id(state.chat("c").unwrap()), "c-b");
        Holder::Chat.keep(&mut state, "c", |kept| {
            kept.put("established", true);
            kept.put("sessionProvider", HARNESS);
            kept.put("forkContext", "before");
        });
        let chat = state.chat("c").unwrap();
        assert_eq!((chat.established, chat.session_provider.as_deref(), chat.extra.text("forkContext")), (Some(true), Some("botkins"), Some("before")));
    }
}
