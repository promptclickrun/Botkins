//! How a bot looks: one of the Botkins characters, in one of the design kit's palettes or in four
//! colors of the person's own, with one of the kit's eye styles (desktop/looks.mjs).
//!
//! `colors` is `[shell, accent, faceplate, eyes]`. "oval" eyes are every character's own and are not
//! saved. The rules are the phone link's, so a look saved on either side means the same on both.

use std::{path::Path, sync::LazyLock};

use bk_base::{Json, JsonMut, Result, Value, js, json, refuse};
use bk_state::{Bot, State};

use crate::util::{edit_bot, is_hex_color};

/// The characters the app started with. A workspace from before saved looks takes its looks from these only.
pub const ORIGINAL_HEADS: [&str; 20] = [
    "beacon", "crumb", "fathom", "goggle", "luna", "morel", "muse", "oakley", "pearl", "pip", "posy", "pounce", "ramble", "skiff", "spool", "sprig", "tinker",
    "toast", "wick", "wicket",
];

/// The characters by id.
pub static HEADS: LazyLock<Vec<&'static str>> = LazyLock::new(|| {
    let mut heads: Vec<&'static str> = ORIGINAL_HEADS.to_vec();
    heads.extend(["drip", "orbit", "pebble", "brim", "clover", "dune", "gloop", "mallow", "ripple", "wisp"]);
    heads.sort_unstable();
    heads
});

/// What a computer with the first set of characters tells a phone.
pub const HEADS_CAPABILITY: &str = "botkin-heads-v2";
/// What a computer with every character tells a phone.
pub const FULL_CATALOG_CAPABILITY: &str = "botkin-heads-v3";
/// What a computer that can download faces tells a phone.
pub const FACE_CAPABILITY: &str = "downloadable-faces-v1";

/// The capabilities about characters that a computer tells a phone.
pub fn head_capabilities() -> [&'static str; 3] {
    [HEADS_CAPABILITY, FULL_CATALOG_CAPABILITY, FACE_CAPABILITY]
}

/// The 7 palettes. Original keeps each character's own colors.
pub const PALETTES: [&str; 7] = ["original", "terracotta", "honey", "fern", "tidepool", "bluebell", "fig"];
/// The kit's eye styles, in its order. "oval" is each character's own.
pub const EYES: [&str; 6] = ["oval", "button", "smile", "sleepy", "wink", "curious"];
/// The palette of a look in four colors of its own.
pub const CUSTOM: &str = "custom";
/// What a computer that keeps eyes and custom colors tells a phone it can do.
pub const LOOKS_CAPABILITY: &str = "looks-v2";

/// The id of a downloadable face: `face-` and a SHA-256 in lowercase hex.
pub fn is_face_id(value: &Value) -> bool {
    value.as_str().is_some_and(|id| id.len() == 69 && id.strip_prefix("face-").is_some_and(|hex| hex.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'))))
}

/// A look as it may be saved, or the reason it can't be.
fn check_look(value: &Value) -> std::result::Result<Value, &'static str> {
    if !value.is_object() {
        return Err("Choose a character for this bot.");
    }
    let head = value.at("head");
    if !head.as_str().is_some_and(|head| HEADS.contains(&head)) && !is_face_id(head) {
        return Err("Unknown character");
    }
    let palette = value.at("palette").as_str();
    if palette != Some(CUSTOM) && !palette.is_some_and(|palette| PALETTES.contains(&palette)) {
        return Err("Unknown palette");
    }
    let mut look = json!({"head": head, "palette": value.at("palette")});
    // Left out or null is the character's own eyes, as on the phone.
    if !value.at("eyes").is_null() {
        let eyes = value.at("eyes").as_str();
        if !eyes.is_some_and(|eyes| EYES.contains(&eyes)) {
            return Err("Unknown eyes");
        }
        if eyes != Some("oval") {
            look.put("eyes", value.at("eyes").clone());
        }
    }
    // Colors belong to a custom look only. With a kit palette they are dropped, as the phone does.
    if palette == Some(CUSTOM) {
        const NEEDS: &str = "Custom colors need four colors such as #c75e35.";
        let Some(colors) =
            value.at("colors").as_array().filter(|colors| colors.len() == 4 && colors.iter().all(|color| color.as_str().is_some_and(is_hex_color)))
        else {
            return Err(NEEDS);
        };
        let lower: Vec<Value> = colors.iter().filter_map(Value::as_str).map(|color| Value::from(color.to_ascii_lowercase())).collect();
        look.put("colors", Value::Array(lower));
    }
    Ok(look)
}

/// A look as given, or `None` when it isn't one this app can draw.
pub fn clean_look(value: &Value) -> Option<Value> {
    check_look(value).ok()
}

/// A look to save. Refuses a character, palette, eyes or colors the app can't draw.
pub fn look_field(value: &Value) -> Result<Value> {
    match check_look(value) {
        Ok(look) => Ok(look),
        Err(reason) => refuse!("{reason}"),
    }
}

/// The hash a bot's id gives: `(sum * 31 + unit) >>> 0` over each character's first UTF-16 unit.
fn hash(text: &str) -> u32 {
    text.chars().fold(7u32, |sum, c| {
        let mut unit = [0u16; 2];
        let first = c.encode_utf16(&mut unit)[0];
        sum.wrapping_mul(31).wrapping_add(u32::from(first))
    })
}

/// The look for a bot that has none: a character few other bots have, in its own colors, so a small
/// team is all different. The same bot among the same others always gets the same one.
///
/// `looks` are the looks in use. `heads` is the original set when restoring a workspace that predates saved looks.
pub fn next_look(id: &str, looks: &[Value], heads: &[&str]) -> Value {
    let used = |head: &str| looks.iter().filter(|look| look.at("head").as_str() == Some(head)).count();
    let fewest = heads.iter().map(|head| used(head)).min().unwrap_or(0);
    let free: Vec<&&str> = heads.iter().filter(|head| used(head) == fewest).collect();
    let pick = free.get(hash(id) as usize % free.len().max(1)).map_or("", |head| **head);
    json!({"head": pick, "palette": "original"})
}

/// [`next_look`] among every character.
pub fn next_look_among_all(id: &str, looks: &[Value]) -> Value {
    next_look(id, looks, &HEADS)
}

fn bot_look(bot: &Bot) -> Value {
    bot.extra.get("look").cloned().unwrap_or(Value::Null)
}

/// Gives every bot a look. A bot keeps the one it has; one without takes the look a phone saved for
/// it (`saved`, by bot id: the `looks` an earlier phone link kept in link.json), else a character few
/// other bots have. Returns true when a bot changed.
pub fn migrate_looks(state: &mut State, saved: &Value) -> bool {
    let mut changed = false;
    // Looks that are already settled count first, so new ones avoid them.
    let ids: Vec<String> = state.bots().iter().map(|bot| bot.id.clone()).collect();
    for id in &ids {
        let Some(bot) = state.bot(id) else { continue };
        let current = bot_look(bot);
        let own = clean_look(&current);
        let look = own.clone().or_else(|| clean_look(saved.at(id)));
        if look.is_some() && own.is_none() {
            changed = true;
        }
        let has_look = state.bot(id).is_some_and(|bot| bot.extra.contains_key("look"));
        // A look that is already as it will be is left alone, so nothing is saved for it.
        if look.as_ref() == Some(&current) || (look.is_none() && !has_look) {
            continue;
        }
        if let Some(bot) = state.bot_mut(id) {
            edit_bot(bot, |map| match look {
                Some(look) => {
                    map.insert("look".to_owned(), look);
                }
                None => {
                    map.shift_remove("look");
                }
            });
        }
    }
    for id in &ids {
        if state.bot(id).is_some_and(|bot| bot.extra.contains_key("look")) {
            continue;
        }
        let looks: Vec<Value> = state.bots().iter().map(bot_look).collect();
        let look = next_look(id, &looks, &ORIGINAL_HEADS);
        if let Some(bot) = state.bot_mut(id) {
            edit_bot(bot, |map| {
                map.insert("look".to_owned(), look);
            });
        }
        changed = true;
    }
    changed
}

/// The looks an earlier phone link kept in `<data>/link/link.json`, by bot id. Empty when there are none.
pub fn link_looks(data_dir: &Path) -> Value {
    let read = || -> Option<Value> {
        let text = std::fs::read_to_string(data_dir.join("link").join("link.json")).ok()?;
        let parsed: Value = serde_json::from_str(js::trim(&text)).ok()?;
        let looks = parsed.at("looks");
        looks.is_object().then(|| looks.clone())
    };
    read().unwrap_or_else(|| json!({}))
}

/// A template's look, when it has one this app can draw.
pub fn template_look(data: &Value) -> Option<Value> {
    clean_look(data.at("look"))
}
