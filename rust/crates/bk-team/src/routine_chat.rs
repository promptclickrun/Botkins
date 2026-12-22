//! Whether a chat is owned by a routine. Follows mobile/link-host/routine-chat.mjs.

use bk_base::Value;

use crate::dynamic::D;

/// Whether a chat is owned by a routine: a routine's own chat, a Proactive routine's, or a script routine's.
/// Never inferred from the title, and never an ordinary chat a routine merely delivers into.
pub fn is_routine_chat(chat: &Value) -> bool {
    D::of(chat).g("schedules").list().iter().any(|entry| D::of(entry).g("routine").is_true())
}
