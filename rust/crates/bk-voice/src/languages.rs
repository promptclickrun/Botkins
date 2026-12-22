//! A language's name in English, as `new Intl.DisplayNames(["en"], { type: "language" }).of(tag)` says
//! it ("en-US" is "American English"). A live voice is told the person's speech language by name.
//!
//! The names are CLDR's, written out by `tests/languages.mjs` into `languages.json`. A tag with
//! variants or extensions is not read: it is given as it is, which is what the app does with a tag
//! `Intl` refuses.

use std::{collections::HashMap, sync::LazyLock};

use bk_base::Value;

struct Names {
    languages: HashMap<String, String>,
    regions: HashMap<String, String>,
    scripts: HashMap<String, String>,
    dialects: HashMap<String, String>,
}

static NAMES: LazyLock<Names> = LazyLock::new(|| {
    let table: Value = serde_json::from_str(include_str!("languages.json")).unwrap_or(Value::Null);
    let read = |key: &str| -> HashMap<String, String> {
        table
            .get(key)
            .and_then(Value::as_object)
            .map(|map| map.iter().filter_map(|(code, name)| Some((code.clone(), name.as_str()?.to_owned()))).collect())
            .unwrap_or_default()
    };
    Names { languages: read("languages"), regions: read("regions"), scripts: read("scripts"), dialects: read("dialects") }
});

/// The language, and the region or script that follow it, when the tag is a plain one.
fn parts(tag: &str) -> Option<(String, Option<String>, Option<String>)> {
    let mut subtags = tag.split('-');
    let language = subtags.next()?;
    if !(2..=3).contains(&language.len()) || !language.bytes().all(|byte| byte.is_ascii_alphabetic()) {
        return None;
    }
    let (mut script, mut region) = (None, None);
    for subtag in subtags {
        let letters = subtag.bytes().all(|byte| byte.is_ascii_alphabetic());
        if script.is_none() && region.is_none() && subtag.len() == 4 && letters {
            let mut chars = subtag.chars();
            script = chars.next().map(|first| first.to_ascii_uppercase().to_string() + &chars.as_str().to_ascii_lowercase());
        } else if region.is_none() && ((subtag.len() == 2 && letters) || (subtag.len() == 3 && subtag.bytes().all(|byte| byte.is_ascii_digit()))) {
            region = Some(subtag.to_ascii_uppercase());
        } else {
            return None;
        }
    }
    Some((language.to_ascii_lowercase(), script, region))
}

/// The name of a language tag, or the tag itself when nothing is known of it.
pub fn display_name(tag: &str) -> String {
    let Some((language, script, region)) = parts(tag) else { return tag.to_owned() };
    let names = &*NAMES;
    // A language that has no name is called by its code, and its region and script are named as usual.
    let base = names.languages.get(&language).cloned().unwrap_or_else(|| language.clone());
    if let (Some(script), None) = (&script, &region)
        && let Some(name) = names.dialects.get(&format!("{language}-{script}"))
    {
        return name.clone();
    }
    if let (None, Some(region)) = (&script, &region)
        && let Some(name) = names.dialects.get(&format!("{language}-{region}"))
    {
        return name.clone();
    }
    let mut inside = Vec::new();
    if let Some(script) = &script {
        inside.push(names.scripts.get(script).cloned().unwrap_or_else(|| script.clone()));
    }
    if let Some(region) = &region {
        inside.push(names.regions.get(region).cloned().unwrap_or_else(|| region.clone()));
    }
    if inside.is_empty() { base } else { format!("{base} ({})", inside.join(", ")) }
}
