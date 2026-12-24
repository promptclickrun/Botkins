//! Whether a chat is owned by a routine. Follows mobile/link-host/routine-chat.mjs.

use bk_base::Value;

use crate::dynamic::D;

/// Whether a chat is owned by a routine: a routine's own chat, a Proactive routine's, or a script routine's.
/// Never inferred from the title, and never an ordinary chat a routine merely delivers into.
pub fn is_routine_chat(chat: &Value) -> bool {
    D::of(chat).g("schedules").list().iter().any(|entry| D::of(entry).g("routine").is_true())
}

/// Whether a chat has something new for the person. A routine's own chat has so only when a run of it was cut off
/// (`unreadFor`): what a routine says lives with the routine.
pub fn is_unread(chat: &Value) -> bool {
    D::of(chat).g("unread").truthy() && (!is_routine_chat(chat) || D::of(chat).g("unreadFor").is_str("interrupted"))
}
