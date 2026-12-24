//! The checks on a bot's own fields (the top of desktop/agents.mjs), and bringing a workspace's
//! sections up to the agent-management model.

use bk_base::{Json, JsonMut, Result, Value, js, refuse};
use bk_state::State;

use crate::util::{edit_bot, is_hex_color};

/// A bot's instructions hold as much as a Copilot agent's prompt, so an existing agent fits as it is.
pub const INSTRUCTIONS_MAX: usize = 30000;

/// A bot's instructions, trimmed, or the reason they can't be used.
pub fn instructions_field(value: &Value) -> Result<String> {
    if value.as_str().is_some_and(|text| js::len(text) > INSTRUCTIONS_MAX) {
        refuse!("Use up to 30,000 characters for instructions.");
    }
    bk_core::rules::text_field(value, INSTRUCTIONS_MAX, "instructions")
}

/// Text cut to `max` units at a word, with an ellipsis, when it is longer.
pub fn clip(text: &str, max: usize) -> String {
    if js::len(text) <= max {
        return text.to_owned();
    }
    let cut = js::slice(text, 0, max.saturating_sub(1));
    // `/\s+\S*$/`: the last run of white space and the word after it.
    let end = cut.char_indices().rev().find(|(_, c)| js::is_space(*c)).map(|(at, _)| at);
    let kept = match end {
        Some(last) => {
            let mut start = last;
            for (at, c) in cut[..last].char_indices().rev() {
                if !js::is_space(c) {
                    break;
                }
                start = at;
            }
            &cut[..start]
        }
        None => cut,
    };
    format!("{kept}…")
}

/// Whether a clause break starts at this place in the text (`\s(?:for|that|who|which|to)\s|[,:;(]|\s[-–—]\s`).
fn breaks_at(rest: &str) -> bool {
    let mut chars = rest.chars();
    let Some(first) = chars.next() else { return false };
    if matches!(first, ',' | ':' | ';' | '(') {
        return true;
    }
    if !js::is_space(first) {
        return false;
    }
    let after = &rest[first.len_utf8()..];
    let spaced = |word: &str| after.strip_prefix(word).and_then(|tail| tail.chars().next()).is_some_and(js::is_space);
    if ["for", "that", "who", "which", "to"].iter().any(|word| spaced(word)) {
        return true;
    }
    let mut dash = after.chars();
    matches!(dash.next(), Some('-' | '–' | '—')) && dash.next().is_some_and(js::is_space)
}

/// A short role from an agent's description: its first clause.
pub fn role_from(description: &Value, fallback: &str) -> String {
    let text = if description.is_null() { String::new() } else { js::string(description) };
    // `.split(/(?<=[.!?])\s/)[0]`
    let mut first = text.as_str();
    let mut before = ' ';
    for (at, c) in text.char_indices() {
        if js::is_space(c) && matches!(before, '.' | '!' | '?') {
            first = &text[..at];
            break;
        }
        before = c;
    }
    let first = first.strip_suffix(['.', '!', '?']).unwrap_or(first);
    let sentence = js::trim(first);
    if sentence.is_empty() {
        return fallback.to_owned();
    }
    if js::len(sentence) <= 60 {
        return sentence.to_owned();
    }
    let cut = sentence.char_indices().find(|(at, _)| breaks_at(&sentence[*at..])).map(|(at, _)| js::len(&sentence[..at]));
    let clause = match cut {
        Some(at) if at > 2 => js::trim(js::slice(sentence, 0, at)),
        _ => "",
    };
    let size = js::len(clause);
    if (3..=90).contains(&size) { clause.to_owned() } else { clip(sentence, 90) }
}

/// A bot's About text, trimmed.
pub fn summary_field(value: &Value) -> Result<String> {
    match value.as_str() {
        Some(text) if js::len(text) <= 240 => Ok(js::trim(text).to_owned()),
        _ => refuse!("Use up to 240 characters for About."),
    }
}

/// A bubble color as `#rrggbb` in lowercase, or `None` for the default (`null` or empty).
pub fn bubble_color_field(value: &Value) -> Result<Option<String>> {
    if value.is_null() {
        return Ok(None);
    }
    if let Some(text) = value.as_str() {
        let trimmed = js::trim(text);
        if trimmed.is_empty() {
            return Ok(None);
        }
        if is_hex_color(trimmed) {
            return Ok(Some(trimmed.to_ascii_lowercase()));
        }
    }
    refuse!("Choose a bubble color as #rrggbb, or leave it empty for default.")
}

/// Brings older workspace files up to the agent-management model. Runs on every load.
pub fn migrate_agents(state: &mut State) {
    if state.key("sections").is_null() {
        *state.key_mut("sections") = Value::Array(Vec::new());
    }
    let sections: Vec<Value> = state.key("sections").as_array().into_iter().flatten().map(|section| section.at("id").clone()).collect();
    let dangling: Vec<String> = state
        .bots()
        .iter()
        .filter(|bot| {
            let id = bot.extra.get("sectionId");
            id.is_some_and(bk_base::json::truthy) && !id.is_some_and(|id| sections.iter().any(|section| section == id))
        })
        .map(|bot| bot.id.clone())
        .collect();
    for id in dangling {
        if let Some(bot) = state.bot_mut(&id) {
            edit_bot(bot, |map| map.put("sectionId", Value::Null));
        }
    }
    // The primary bot always shows.
    if let Some(first) = state.bots().first().filter(|bot| bot.hidden != Some(false)).map(|bot| bot.id.clone())
        && let Some(bot) = state.bot_mut(&first)
    {
        bot.hidden = Some(false);
    }
}
