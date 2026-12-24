//! The parts of `terminal/identity.mjs` an outside agent's profile is made of: the id's form, the
//! fields, how each is checked, and the mark a message from it carries.

use std::sync::LazyLock;

use bk_base::{Map, Value, js};
use regex::Regex;

/// An outside agent's id: "agent_" and 32 lowercase hex digits.
pub static AGENT_ID: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^agent_[0-9a-f]{32}$").expect("a fixed pattern"));
/// What a caller may set. `hostName` is this computer's own name at the moment a message is sent,
/// so it is never set or kept.
pub const IDENTITY_FIELDS: [&str; 5] = ["name", "role", "about", "source", "emoji"];
/// How long each field may be, in characters as JavaScript counts them.
const LIMITS: [(&str, usize); 6] = [("name", 60), ("role", 80), ("about", 240), ("source", 40), ("emoji", 16), ("hostName", 60)];
const LABELS: [(&str, &str); 6] = [
    ("name", "The agent's name"),
    ("role", "The agent's role"),
    ("about", "The about text"),
    ("source", "The source"),
    ("emoji", "The emoji"),
    ("hostName", "This computer's name"),
];

/// Characters that are not shown as they are: control and format characters, line separators,
/// invisible fillers, variation selectors and the tag block.
static UNSHOWN: LazyLock<Regex> = LazyLock::new(|| {
    Regex::new(r"[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\x{034f}\x{115f}\x{1160}\x{180e}\x{3164}\x{ffa0}\x{fe00}-\x{fe0f}\x{e0000}-\x{e007f}\x{e0100}-\x{e01ef}]")
        .expect("a fixed pattern")
});
static BRACKETS: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\[\]<>]").expect("a fixed pattern"));

/// Whether text has a character that is not shown as it is (`hasUnshown`).
pub fn has_unshown(text: &str) -> bool {
    UNSHOWN.is_match(text)
}

fn label(field: &str) -> &'static str {
    LABELS.iter().find(|(name, _)| *name == field).map_or("That", |(_, label)| label)
}

/// One field, checked: the text trimmed, or nothing when there is none (nothing, or nothing but
/// spaces). Anything else that is wrong is refused in plain words, never fixed up quietly.
pub fn identity_field(field: &str, value: &Value) -> Result<Option<String>, String> {
    if value.is_null() {
        return Ok(None);
    }
    let label = label(field);
    let Some(text) = value.as_str() else { return Err(format!("{label} is text, in one line.")) };
    let text = js::trim(text);
    if text.is_empty() {
        return Ok(None);
    }
    let limit = LIMITS.iter().find(|(name, _)| *name == field).map_or(0, |(_, limit)| *limit);
    if js::len(text) > limit {
        return Err(format!("{label} is too long: {limit} characters at most."));
    }
    if BRACKETS.is_match(text) {
        return Err(format!(
            "{label} can't hold [, ], < or >. Brackets are how a message says who sent it and where a quoted conversation ends, so a name with them could look like somebody else or close the quote early."
        ));
    }
    if has_unshown(text) {
        return Err(format!(
            "{label} can't hold control characters, marks that turn text around, or characters that take no room. It is one line of plain text."
        ));
    }
    Ok(Some(text.to_owned()))
}

/// The mark a message carries as its `from`, or nothing when the profile has no name. `host_name`
/// is the computer's name; one that doesn't fit the rules is left out rather than cut down.
pub fn external_agent_from(agent_id: &str, profile: &Value, host_name: Option<&str>) -> Option<Value> {
    if !AGENT_ID.is_match(agent_id) {
        return None;
    }
    let field = |name: &str| profile.get(name).and_then(Value::as_str).filter(|text| !text.is_empty());
    let name = field("name")?;
    let mut mark = Map::new();
    mark.insert("kind".into(), "agent".into());
    mark.insert("agentId".into(), agent_id.into());
    mark.insert("name".into(), name.into());
    for key in ["role", "about", "source", "emoji"] {
        if let Some(text) = field(key) {
            mark.insert(key.into(), text.into());
        }
    }
    if let Some(host) = host_name.and_then(|host| identity_field("hostName", &Value::from(host)).ok().flatten()) {
        mark.insert("hostName".into(), host.into());
    }
    mark.insert("via".into(), "external".into());
    Some(Value::Object(mark))
}
