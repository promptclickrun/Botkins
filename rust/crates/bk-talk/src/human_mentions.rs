//! Human @mentions in shared chats: finds when a person or bot addresses someone in the chat by
//! @Name, so Botkins can send them a "{Name} mentioned you in a chat" notification. Follows
//! desktop/human-mentions.mjs.

use std::{collections::HashMap, sync::LazyLock};

use bk_base::{Json, Value, js};
use regex::Regex;

use crate::util::Fields;

/// Whether a UTF-16 unit is a letter, a number or `_` (a lone half of a pair is none of them).
pub(crate) fn is_word_unit(unit: u16) -> bool {
    static WORD: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[\p{L}\p{N}_]$").expect("a fixed pattern"));
    char::from_u32(u32::from(unit)).is_some_and(|c| WORD.is_match(c.encode_utf8(&mut [0; 4])))
}

/// Replaces fenced code blocks and inline code spans with spaces so code examples don't trigger mentions.
fn strip_code(text: &str) -> String {
    static FENCED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(?s)```.*?```").expect("a fixed pattern"));
    static INLINE: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"`[^`\n]+`").expect("a fixed pattern"));
    let blank = |found: &regex::Captures| " ".repeat(js::len(&found[0]));
    let text = FENCED.replace_all(text, blank);
    INLINE.replace_all(&text, blank).into_owned()
}

/// A person who can be mentioned.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Person {
    /// The id of the person.
    pub id: String,
    /// The name that is matched in text.
    pub name: String,
}

impl Person {
    /// As the JavaScript's `{ id, name }`.
    pub fn to_json(&self) -> Value {
        Fields::new().put("id", self.id.clone()).put("name", self.name.clone()).value()
    }
}

fn first_word(name: &str) -> &str {
    name.split(js::is_space).next().unwrap_or("")
}

/// Finds the people in a chat who are @mentioned in `text`.
///
/// Matches each person's full display name (case-insensitive), plus their first name when that first
/// name is unambiguous among the people in the chat. Requires `@` to not be preceded by a word
/// character (so emails like `colt@example.com` are ignored) and the matched name to not be followed by
/// a word character. Never includes `exclude_id` (a sender mentioning themselves). Gives the people
/// once each, in order of first mention.
pub fn find_human_mentions(text: &Value, people: &Value, exclude_id: Option<&str>) -> Vec<Person> {
    let Some(text) = text.as_str().filter(|text| text.contains('@')) else { return Vec::new() };
    let valid: Vec<Person> = people
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|person| {
            let id = person.text("id").filter(|id| !id.is_empty())?;
            let name = js::trim(person.text("name")?);
            (!name.is_empty()).then(|| Person { id: id.to_owned(), name: name.to_owned() })
        })
        .collect();
    if valid.is_empty() {
        return Vec::new();
    }
    // Count full names and first names across ALL people in the chat (including the sender) so an
    // ambiguous first name never silently routes to the wrong person.
    let full_names: Vec<String> = valid.iter().map(|person| person.name.to_lowercase()).collect();
    let mut first_counts: HashMap<&str, usize> = HashMap::new();
    for full in &full_names {
        let first = first_word(full);
        if !first.is_empty() && first != full {
            *first_counts.entry(first).or_default() += 1;
        }
    }
    let mut candidates: Vec<(Vec<u16>, &Person)> = Vec::new();
    for (person, full) in valid.iter().zip(&full_names) {
        if exclude_id.is_some_and(|id| !id.is_empty() && person.id == id) {
            continue;
        }
        candidates.push((full.encode_utf16().collect(), person));
        let first = first_word(full);
        if !first.is_empty() && first != full && js::len(first) >= 2 && first_counts.get(first) == Some(&1) && !full_names.iter().any(|name| name == first) {
            candidates.push((first.encode_utf16().collect(), person));
        }
    }
    if candidates.is_empty() {
        return Vec::new();
    }
    candidates.sort_by_key(|(token, _)| std::cmp::Reverse(token.len()));

    let lower: Vec<u16> = strip_code(text).to_lowercase().encode_utf16().collect();
    let mut matched: Vec<(usize, &Person)> = Vec::new();
    let mut i = 0;
    while i < lower.len() {
        if lower[i] != u16::from(b'@') || (i > 0 && is_word_unit(lower[i - 1])) {
            i += 1;
            continue;
        }
        for (token, person) in &candidates {
            if !lower[i + 1..].starts_with(token) {
                continue;
            }
            let end = i + 1 + token.len();
            if end < lower.len() && is_word_unit(lower[end]) {
                continue;
            }
            if !matched.iter().any(|(_, seen)| seen.id == person.id) {
                matched.push((i, person));
            }
            i = end - 1;
            break;
        }
        i += 1;
    }
    matched.sort_by_key(|(at, _)| *at);
    matched.into_iter().map(|(_, person)| person.clone()).collect()
}

/// Notification title for a human @mention.
pub fn mention_title(by_name: Option<&str>) -> String {
    let who = by_name.map(js::trim).filter(|name| !name.is_empty()).unwrap_or("Someone");
    format!("{who} mentioned you in a chat")
}
