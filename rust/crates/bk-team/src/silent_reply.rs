//! The reply that asks to say nothing. Follows mobile/link-host/silent-reply.mjs.

use bk_base::{Value, js};

use crate::dynamic::D;

/// Only an entire assistant reply can request silence. Quotes and explanations remain ordinary text.
pub const SILENT: &str = "[SILENT]";

/// Whether a text is the silent marker alone.
pub fn is_silent(text: Option<&Value>) -> bool {
    D(text).str().is_some_and(|text| js::trim(text) == SILENT)
}

/// Whether a message is an assistant reply that asks for silence.
pub fn is_silent_message(message: &Value) -> bool {
    D::of(message).g("role").is_str("assistant") && is_silent(D::of(message).g("text").0)
}

/// Whether a text, as it streams in, may still turn out to be the silent marker.
pub fn may_be_silent(text: Option<&str>) -> bool {
    let start = js::trim_start(text.unwrap_or_default());
    SILENT.starts_with(start) || (start.starts_with(SILENT) && js::trim_end(start) == SILENT)
}

/// What a stream shows so far: nothing while it may still be the silent marker.
pub fn visible_stream(text: Option<&str>) -> String {
    if may_be_silent(text) { String::new() } else { text.unwrap_or_default().to_owned() }
}
