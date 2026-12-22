//! A reaction on a message: one emoji for each person or bot.
//!
//! Follows mobile/link-host/message-reactions.mjs.

use std::sync::LazyLock;

use bk_base::{Json, JsonMut, Result, Value, js, json, refuse};
use bk_state::Message;
use regex::Regex;

/// What became of a reaction.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum Reacted {
    /// A later choice of the same device was here first.
    Stale,
    /// It is what it was.
    Unchanged,
    Changed,
}

fn is_emoji(text: &str) -> bool {
    static PICTURE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\p{Extended_Pictographic}$").expect("a fixed pattern"));
    // Only the form that is recommended for exchange counts, as in JavaScript's RGI_Emoji.
    js::len(text) <= 64 && (emojis::get(text).is_some_and(|emoji| emoji.as_str() == text) || PICTURE.is_match(text))
}

/// Sets the reaction of an actor, or takes it back with an empty one, which a bot can't.
///
/// `write_id` is `<a uuid of the device>:<its count>`: a choice that arrives after a later one of
/// the same device changes nothing.
pub(crate) fn set_reaction(message: &mut Message, emoji: &str, actor: &str, write_id: Option<&str>) -> Result<Reacted> {
    static WRITE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)^([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}):([1-9][0-9]{0,15})$").expect("a fixed pattern"));
    let clear = emoji.is_empty() && !actor.starts_with("bot:");
    if !clear && !is_emoji(emoji) {
        refuse!("Choose one emoji to react.");
    }
    if let Some(id) = write_id {
        let found = WRITE.captures(id);
        let count = found.as_ref().and_then(|found| found[2].parse::<i64>().ok()).filter(|count| *count <= 9_007_199_254_740_991);
        let (Some(found), Some(count)) = (found, count) else { refuse!("Invalid reaction write ID.") };
        let key = format!("{actor}:{}", found[1].to_lowercase());
        // The place is kept also for a choice that changes nothing: it can have overtaken another.
        if message.extra.at("reactionCursors").whole(&key).unwrap_or(0) >= count {
            return Ok(Reacted::Stale);
        }
        message.extra.object_mut("reactionCursors").put(&key, count);
    }
    let own = |reaction: &&Value| reaction.text("actor") == Some(actor);
    let reactions = message.extra.list("reactions");
    if reactions.iter().find(own).and_then(|reaction| reaction.text("emoji")).unwrap_or_default() == emoji {
        return Ok(Reacted::Unchanged);
    }
    let mut next: Vec<Value> = reactions.iter().filter(|reaction| !own(reaction)).cloned().collect();
    if !clear {
        next.push(json!({"actor": actor, "emoji": emoji}));
    }
    message.extra.put("reactions", next);
    Ok(Reacted::Changed)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn one_emoji_for_each_and_the_last_choice_wins() {
        let mut message = Message::new("assistant", "hi", 1);
        assert_eq!(set_reaction(&mut message, "👍", "owner", None).unwrap(), Reacted::Changed);
        assert_eq!(set_reaction(&mut message, "👍", "owner", None).unwrap(), Reacted::Unchanged);
        assert_eq!(set_reaction(&mut message, "👨‍👩‍👧", "member:a", None).unwrap(), Reacted::Changed);
        assert_eq!(set_reaction(&mut message, "❤️", "owner", None).unwrap(), Reacted::Changed);
        assert_eq!(message.extra.at("reactions"), &json!([{"actor": "member:a", "emoji": "👨‍👩‍👧"}, {"actor": "owner", "emoji": "❤️"}]));
        assert_eq!(set_reaction(&mut message, "", "owner", None).unwrap(), Reacted::Changed);
        assert_eq!(message.extra.list("reactions").len(), 1);
        for wrong in ["ab", "👍👍", " 👍", "a"] {
            assert_eq!(set_reaction(&mut message, wrong, "owner", None).unwrap_err().message(), "Choose one emoji to react.", "{wrong}");
        }
        assert!(set_reaction(&mut message, "", "bot:x", None).is_err());
    }

    #[test]
    fn a_choice_that_was_overtaken_changes_nothing() {
        let mut message = Message::new("assistant", "hi", 1);
        let id = |count: u32| format!("0a0a0a0a-1111-2222-3333-444444444444:{count}");
        assert_eq!(set_reaction(&mut message, "👍", "owner", Some(&id(2))).unwrap(), Reacted::Changed);
        assert_eq!(set_reaction(&mut message, "😂", "owner", Some(&id(1))).unwrap(), Reacted::Stale);
        assert_eq!(set_reaction(&mut message, "👍", "owner", Some(&id(3))).unwrap(), Reacted::Unchanged);
        assert_eq!(message.extra.at("reactionCursors").whole(&format!("owner:{}", &id(3)[..36])), Some(3));
        assert_eq!(set_reaction(&mut message, "👍", "owner", Some("x:1")).unwrap_err().message(), "Invalid reaction write ID.");
    }
}
