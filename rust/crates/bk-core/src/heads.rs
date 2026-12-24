//! The characters a bot can be (desktop/desktop/link/botkin-heads.mjs).

use std::borrow::Cow;

use bk_base::{Json, JsonMut, Value, js, json};

/// The characters by id.
pub const HEADS: [&str; 10] = ["brim", "clover", "drip", "dune", "gloop", "mallow", "orbit", "pebble", "ripple", "wisp"];

/// The first kit's 20 robots, retired: each with the character that is drawn in its place, and the palette nearest its
/// own color. Their ids still arrive from saved workspaces, older apps, templates and backups. The order is the first
/// kit's: a bot with no saved look is counted off it, so it keeps its color.
const RETIRED: [(&str, &str, &str); 20] = [
    ("beacon", "ripple", "fern"),
    ("crumb", "mallow", "honey"),
    ("fathom", "ripple", "fern"),
    ("goggle", "orbit", "terracotta"),
    ("luna", "orbit", "tidepool"),
    ("morel", "brim", "terracotta"),
    ("muse", "brim", "fern"),
    ("oakley", "pebble", "honey"),
    ("pearl", "gloop", "terracotta"),
    ("pip", "drip", "terracotta"),
    ("posy", "clover", "fern"),
    ("pounce", "dune", "honey"),
    ("ramble", "gloop", "fern"),
    ("skiff", "dune", "honey"),
    ("spool", "pebble", "honey"),
    ("sprig", "clover", "terracotta"),
    ("tinker", "wisp", "honey"),
    ("toast", "mallow", "honey"),
    ("wick", "drip", "honey"),
    ("wicket", "wisp", "honey"),
];

/// What a computer with the first set of characters tells a phone.
pub const HEADS_CAPABILITY: &str = "botkin-heads-v2";
/// What a computer with every character tells a phone.
pub const FULL_CATALOG_CAPABILITY: &str = "botkin-heads-v3";
/// What a computer that can download faces tells a phone.
pub const FACE_CAPABILITY: &str = "downloadable-faces-v1";
/// The capabilities about characters that a computer tells a phone: older apps offer only what it says it can save.
pub const HEAD_CAPABILITIES: [&str; 3] = [HEADS_CAPABILITY, FULL_CATALOG_CAPABILITY, FACE_CAPABILITY];

fn retired(look: &Value) -> Option<(&'static str, &'static str)> {
    let head = look.text("head")?;
    RETIRED.iter().find(|(id, ..)| *id == head).map(|(_, head, palette)| (*head, *palette))
}

/// Whether a look's character is one of the retired.
pub fn is_retired(look: &Value) -> bool {
    retired(look).is_some()
}

/// A look with a retired character, as it is drawn now: its eyes and colors kept. Any other look as it is.
pub fn kept_look(look: &Value) -> Cow<'_, Value> {
    let Some((head, palette)) = retired(look) else { return Cow::Borrowed(look) };
    let mut kept = look.clone();
    kept.put("head", head);
    if !look.truthy("palette") || look.text("palette") == Some("original") {
        kept.put("palette", palette);
    }
    Cow::Owned(kept)
}

/// The number a bot's id gives: `(sum * 31 + unit) >>> 0` over each character's first UTF-16 unit.
pub fn id_hash(id: &str) -> usize {
    let hash = id.chars().fold(7u32, |sum, c| {
        let mut units = [0u16; 2];
        sum.wrapping_mul(31).wrapping_add(u32::from(c.encode_utf16(&mut units)[0]))
    });
    hash as usize
}

/// The look of a bot that has none saved.
pub fn default_look(bot_id: &Value) -> Value {
    let id = if bot_id.is_null() { String::new() } else { js::string(bot_id) };
    let (_, head, palette) = RETIRED[id_hash(&id) % RETIRED.len()];
    json!({"head": head, "palette": palette})
}
