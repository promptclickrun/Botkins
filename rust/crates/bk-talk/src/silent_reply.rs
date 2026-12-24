//! The reply that asks to say nothing. Follows mobile/link-host/silent-reply.mjs.

use bk_base::js;
use bk_state::Message;

/// Only an entire assistant reply can request silence. Quotes and explanations remain ordinary text.
pub const SILENT: &str = "[SILENT]";

/// Whether a text is the silent marker alone.
pub fn is_silent(text: &str) -> bool {
    js::trim(text) == SILENT
}

/// Whether a message is an assistant reply that asks for silence.
pub fn is_silent_message(message: &Message) -> bool {
    message.role == "assistant" && message.text.as_deref().is_some_and(is_silent)
}

/// Whether a text, as it streams in, may still turn out to be the silent marker.
pub fn may_be_silent(text: &str) -> bool {
    let start = js::trim_start(text);
    SILENT.starts_with(start) || (start.starts_with(SILENT) && js::trim_end(start) == SILENT)
}

/// What a stream shows so far: nothing while it may still be the silent marker.
pub fn visible_stream(text: &str) -> &str {
    if may_be_silent(text) { "" } else { text }
}
