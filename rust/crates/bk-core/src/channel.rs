//! The channel an id names, for guest links: a project, a topic channel, or the project that a topic channel grew into.
//!
//! Follows `channelOf` and `readers` in desktop/desktop/guests.mjs. It is here because who reads a chat is part of
//! knowing its people.

use bk_base::{Json, Value};
use bk_state::{Chat, Docs, State};

/// A guest link that is on, as the rest of the host sees it: who reads a chat through it.
#[derive(Clone, Debug, PartialEq)]
pub struct GuestLink {
    pub link: String,
    /// The channel it was made for.
    pub channel: String,
    /// When it ends, in milliseconds. A link past it reads nothing.
    pub until: f64,
}

/// A channel: the project or topic chat an id names, with the chat its people write in.
pub struct Channel<'a> {
    pub id: &'a str,
    pub chat: Option<&'a Chat>,
    pub project: Option<&'a Value>,
    pub title: String,
    pub purpose: String,
}

/// The channel an id names.
pub fn channel_of<'a>(state: &'a State, id: &str) -> Option<Channel<'a>> {
    let chats = state.chats();
    let projects = state.docs(Docs::Projects);
    let topic = |chat: &Chat| chat.extra.truthy("topicChannel");
    let in_project = |chat: &Chat| chat.extra.truthy("projectChat");
    let named = chats.iter().find(|chat| chat.id == id && (topic(chat) || in_project(chat)));
    let channel_chat = |project: &Value| project.at("channel").text("chatId").map(str::to_owned);
    let project = projects.iter().find(|project| project.text("id") == Some(id)).or_else(|| {
        let named = named?;
        if in_project(named) {
            return projects.iter().find(|project| project.text("id") == named.project_id.as_deref());
        }
        projects.iter().find(|project| channel_chat(project).as_deref() == Some(named.id.as_str()))
    });
    let chat = named.or_else(|| {
        let project = project?;
        let own = channel_chat(project);
        chats
            .iter()
            .find(|chat| own.as_deref() == Some(chat.id.as_str()) && topic(chat))
            .or_else(|| chats.iter().find(|chat| in_project(chat) && chat.project_id.as_deref() == project.text("id")))
    });
    let id = match (project.and_then(|project| project.text("id")), chat) {
        (Some(id), _) => id,
        (None, Some(chat)) => chat.id.as_str(),
        (None, None) => return None,
    };
    let topical = chat.filter(|chat| topic(chat));
    let title = match topical {
        Some(chat) => chat.title.clone(),
        None => project.and_then(|project| project.text("name")).map(str::to_owned),
    };
    let purpose = match topical {
        Some(chat) => chat.extra.object("topicChannel").and_then(|topic| topic.text("purpose")),
        None => project.and_then(|project| project.text("description")),
    };
    Some(Channel {
        id,
        chat,
        project,
        title: title.filter(|title| !title.is_empty()).unwrap_or_else(|| "Channel".into()),
        purpose: purpose.unwrap_or_default().to_owned(),
    })
}

/// Whether a link made for `channel` is read in this chat.
pub fn reads(state: &State, channel: &str, chat: &str) -> bool {
    channel_of(state, channel).is_some_and(|found| found.chat.is_some_and(|found| found.id == chat))
}
