//! A reaction on a message: one emoji for each person or bot. Follows `message-reactions.mjs`.

use std::sync::LazyLock;

use bk_base::{Json, JsonMut, Result, Value, js, json};
use bk_methods::access::refusal;
use regex::Regex;

/// What became of a reaction.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Reacted {
    /// A later choice of the same device was here first.
    Stale,
    /// It is what it was.
    Unchanged,
    Changed,
}

impl Reacted {
    /// The word the JavaScript answers with.
    pub fn word(self) -> &'static str {
        match self {
            Self::Stale => "stale",
            Self::Unchanged => "unchanged",
            Self::Changed => "changed",
        }
    }
}

fn is_emoji(text: &str) -> bool {
    static PICTURE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^\p{Extended_Pictographic}$").expect("a fixed pattern"));
    // Only the form that is recommended for exchange counts, as in JavaScript's RGI_Emoji.
    emojis::get(text).is_some_and(|emoji| emoji.as_str() == text) || PICTURE.is_match(text)
}

/// Sets the reaction of an actor on a message's fields (`reactions`, `reactionCursors`), or takes
/// it back with an empty one, which a bot can't.
///
/// `write_id` is `<a uuid of the device>:<its count>`: a choice that arrives after a later one of
/// the same device changes nothing. Its absence is `None`; a `null` is a bad id.
pub fn set_reaction(fields: &mut impl JsonMut, emoji: &Value, actor: &str, write_id: Option<&Value>) -> Result<Reacted> {
    static WRITE: LazyLock<Regex> =
        LazyLock::new(|| Regex::new(r"(?i)^([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}):([1-9][0-9]{0,15})$").expect("a fixed pattern"));
    let clear = emoji.as_str() == Some("") && !actor.starts_with("bot:");
    let text = emoji.as_str();
    if !clear && !text.is_some_and(|text| js::len(text) <= 64 && is_emoji(text) && js::trim(text) == text) {
        return Err(refusal("Choose one emoji to react."));
    }
    let text = text.unwrap_or_default();
    if let Some(id) = write_id {
        let found = id.as_str().and_then(|id| WRITE.captures(id));
        let count = found.as_ref().and_then(|found| found[2].parse::<i64>().ok()).filter(|count| *count <= 9_007_199_254_740_991);
        let (Some(found), Some(count)) = (found, count) else { return Err(refusal("Invalid reaction write ID.")) };
        let key = format!("{actor}:{}", found[1].to_lowercase());
        // The place is kept also for a choice that changes nothing: it can have overtaken another.
        if fields.fields().at("reactionCursors").whole(&key).unwrap_or(0) >= count {
            return Ok(Reacted::Stale);
        }
        fields.fields().object_mut("reactionCursors").put(&key, count);
    }
    let own = |reaction: &&Value| reaction.text("actor") == Some(actor);
    let reactions = fields.fields().list("reactions");
    if reactions.iter().find(own).and_then(|reaction| reaction.text("emoji")).unwrap_or_default() == text {
        return Ok(Reacted::Unchanged);
    }
    let mut next: Vec<Value> = reactions.iter().filter(|reaction| !own(reaction)).cloned().collect();
    if !clear {
        next.push(json!({"actor": actor, "emoji": text}));
    }
    fields.fields().put("reactions", next);
    Ok(Reacted::Changed)
}
