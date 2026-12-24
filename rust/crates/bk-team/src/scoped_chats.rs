//! Scoped chats: one long-lived chat per (bot, work item), where the work item is a task, an Epic or a
//! project. Follows desktop/desktop/scoped-chats.mjs.
//!
//! A bot that comes back to the same work (a reviewer asked to re-review after fixes, an orchestrator getting
//! the next result under its Epic) lands in the chat it used last time, so it keeps its context and its
//! provider's prompt cache instead of rediscovering everything in a fresh chat.
//!
//! A scoped chat is an ordinary chat with `scope: { kind, id }`; the lookup key is (chat.botId, scope). Chats
//! made before scopes existed (an Epic's `orchestrationChatId`, a task's `reviewChatId`) are adopted the first
//! time they are looked up for the bot that owns them.

use bk_base::{Result, Value, js, json, refuse};

use crate::dynamic::{D, string_of};

/// Finds the chat a scope had before scopes were marked on chats: its id from the host's old records.
pub type Legacy<'a> = &'a dyn Fn(&Value) -> Option<Value>;

/// The kinds of work a chat can be scoped to.
pub const SCOPE_KINDS: [&str; 3] = ["task", "epic", "project"];

fn title_prefix(kind: &str) -> &'static str {
    match kind {
        "task" => "Review · ",
        "epic" => "Epic · ",
        _ => "Project · ",
    }
}

/// Whether a chat is the given bot's chat for the given scope.
pub fn in_scope(chat: &Value, bot_id: Option<&Value>, scope: &Value) -> bool {
    let (chat, scope) = (D::of(chat), D::of(scope));
    chat.g("botId") == D(bot_id) && chat.g("scope").g("kind") == scope.g("kind") && chat.g("scope").g("id") == scope.g("id") && !chat.g("archived").truthy()
}

/// A chat that was found, and whether it was adopted (given its scope), which the caller saves.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Found {
    /// Position of the chat in the list.
    pub index: usize,
    /// Whether the chat was adopted from an older form.
    pub adopted: bool,
}

/// The bot's chat for the first scope in `scopes` that has one. `scopes` runs from the narrowest to the widest
/// (task, then its Epic, then its project), so a bot reuses the closest work it already did. `legacy(scope)`
/// may name a chat id made before scopes; it is adopted when it belongs to the bot.
pub fn find_scoped_chat(chats: &mut [Value], bot_id: Option<&Value>, scopes: &[Value], legacy: Option<Legacy>) -> Option<Found> {
    for scope in scopes {
        if let Some(index) = chats.iter().position(|chat| in_scope(chat, bot_id, scope)) {
            return Some(Found { index, adopted: false });
        }
        let Some(old_id) = legacy.and_then(|legacy| legacy(scope)).filter(|id| D(Some(id)).truthy()) else {
            continue;
        };
        let old = chats.iter().position(|chat| {
            let chat = D::of(chat);
            chat.g("id").0 == Some(&old_id) && chat.g("botId") == D(bot_id) && !chat.g("scope").truthy() && !chat.g("archived").truthy()
        });
        if let Some(index) = old {
            let (kind, id) = (D::of(scope).g("kind").0.cloned().unwrap_or(Value::Null), D::of(scope).g("id").0.cloned());
            let mut made = json!({ "kind": kind });
            if let (Some(id), Some(fields)) = (id, made.as_object_mut()) {
                fields.insert("id".into(), id);
            }
            if let Some(fields) = chats[index].as_object_mut() {
                fields.insert("scope".into(), made);
            }
            return Some(Found { index, adopted: true });
        }
    }
    None
}

/// What `scoped_chat` did.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Scoped {
    /// Where the chat is in the list.
    pub index: usize,
    /// Whether the chat was made now, or adopted: either way the caller saves.
    pub changed: bool,
}

/// The bot's chat for `scope`, made the first time it is asked for. `title` names the work item. `create`
/// makes a chat for the bot with the given title, adds it to the list, and says where it went.
pub fn scoped_chat(
    chats: &mut Vec<Value>,
    bot_id: Option<&Value>,
    scope: &Value,
    title: Option<&Value>,
    legacy: Option<Legacy>,
    create: impl FnOnce(&mut Vec<Value>, &str) -> Result<usize>,
) -> Result<Scoped> {
    let scope_d = D(Some(scope));
    let kind = scope_d.g("kind").str().filter(|kind| SCOPE_KINDS.contains(kind));
    let Some(kind) = kind.filter(|_| scope_d.g("id").truthy()) else {
        refuse!("Choose a task, Epic or project.");
    };
    if let Some(found) = find_scoped_chat(chats, bot_id, std::slice::from_ref(scope), legacy) {
        return Ok(Scoped { index: found.index, changed: found.adopted });
    }
    let named = if D(title).nullish() { String::new() } else { string_of(D(title)) };
    let index = create(chats, &format!("{}{}", title_prefix(kind), js::head(&named, 70)))?;
    let id = scope_d.g("id").0.cloned().unwrap_or(Value::Null);
    if let Some(fields) = chats.get_mut(index).and_then(Value::as_object_mut) {
        fields.insert("scope".into(), json!({ "kind": kind, "id": id }));
    }
    Ok(Scoped { index, changed: true })
}
