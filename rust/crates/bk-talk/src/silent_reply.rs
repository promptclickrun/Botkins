//! The reply that asks to say nothing. Follows mobile/link-host/silent-reply.mjs.

use std::borrow::Cow;

use bk_base::js;
use bk_state::Message;

/// Only an entire assistant reply can request silence. Quotes and explanations remain ordinary text.
pub const SILENT: &str = "[SILENT]";

/// Whether a text is the silent marker alone.
pub fn is_silent(text: &str) -> bool {
    js::trim(text) == SILENT
}

/// What a reply says without the silent markers between its paragraphs. A turn that stays open, for a
/// command in the background, puts the replies of its model one below the other: "nothing to add" then
/// comes as a paragraph of its own under what was said before. A reply of markers alone is one marker.
pub fn spoken(text: &str) -> Cow<'_, str> {
    if !text.contains(SILENT) || !text.split("\n\n").any(is_silent) {
        return Cow::Borrowed(text);
    }
    let said: Vec<&str> = text.split("\n\n").filter(|paragraph| !is_silent(paragraph)).collect();
    if said.iter().all(|paragraph| js::trim(paragraph).is_empty()) { Cow::Borrowed(SILENT) } else { Cow::Owned(said.join("\n\n")) }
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

/// What a stream shows so far: nothing while it may still be the silent marker, and no last paragraph
/// that may still be one.
pub fn visible_stream(text: &str) -> Cow<'_, str> {
    if may_be_silent(text) {
        return Cow::Borrowed("");
    }
    let shown = match text.rsplit_once("\n\n") {
        Some((before, last)) if !js::trim(last).is_empty() && may_be_silent(last) => before,
        _ => text,
    };
    let said = spoken(shown);
    if is_silent(&said) { Cow::Borrowed("") } else { said }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_silent_reply_under_another_is_not_shown() {
        assert_eq!(spoken("Done.\n\n[SILENT]"), "Done.");
        assert_eq!(spoken("Done.\n\n[SILENT]\n\nOne more thing."), "Done.\n\nOne more thing.");
        assert_eq!(spoken("[SILENT]\n\nMerged."), "Merged.");
        assert_eq!(spoken("[SILENT]\n\n[SILENT]"), SILENT);
        for whole in ["", "Done.", "You just sent a [SILENT] here.", "```\n[SILENT]\n```", "- [SILENT]\n\nA list."] {
            assert_eq!(spoken(whole), whole);
        }
    }

    #[test]
    fn a_marker_is_never_seen_while_it_streams_in() {
        for end in 1..=SILENT.len() {
            assert_eq!(visible_stream(&format!("Done.\n\n{}", &SILENT[..end])), "Done.");
        }
        assert_eq!(visible_stream("Done.\n\n[SILENT]\n"), "Done.");
        assert_eq!(visible_stream("[SILENT]\n\n[SILENT]"), "");
        assert_eq!(visible_stream("Done.\n\n"), "Done.\n\n");
        assert_eq!(visible_stream("Done.\n\n[Silent film](https://example.com)"), "Done.\n\n[Silent film](https://example.com)");
    }
}
