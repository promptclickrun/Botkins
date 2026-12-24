//! One id per model (`model-ids.mjs`).
//!
//! A provider can name a model by a family alias ("opus", "sonnet", or "claude/opus" through the
//! Copilot runtime) that stands for whichever generation is current, and its catalog says which one
//! that is (Claude Code lists `opus` with resolvedModel `claude-opus-5-5`). Usage, names and prompt
//! profiles go by the model itself, so every alias is read as the concrete id it stands for: from
//! what a provider's catalog said ([`note_model_alias`]), else the rate table's
//! `claude-<family>-latest` alias, else the bare family name, so the alias's spellings still agree.
//!
//! The aliases a provider reported live in this process only.

use std::{
    collections::BTreeMap,
    sync::{LazyLock, Mutex, PoisonError},
};

use bk_base::{Json, Value, json::truthy};
use regex::Regex;

use crate::{pricing::RateTable, util::text_of};

const FAMILIES: [&str; 5] = ["opus", "sonnet", "haiku", "fable", "mythos"];

static ALIAS: LazyLock<Regex> = LazyLock::new(|| Regex::new(&format!("^(?:claude-)?({})(?:-latest)?$", FAMILIES.join("|"))).expect("a fixed pattern"));
static CONCRETE: LazyLock<Regex> = LazyLock::new(|| {
    let families = FAMILIES.join("|");
    Regex::new(&format!("^claude-({families})-[0-9]|^claude-[0-9]+(?:-[0-9]+)?-({families})(?-u:\\b)")).expect("a fixed pattern")
});
static BRACKET: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\[[^\]]*\]$").expect("a fixed pattern"));
static DOTTED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"([0-9])\.([0-9])").expect("a fixed pattern"));
static STAMP: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"-20[0-9]{6}$").expect("a fixed pattern"));
static DATED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"-[0-9]{4}-[0-9]{2}-[0-9]{2}$").expect("a fixed pattern"));

/// What the provider catalogs said each family alias stands for: family to concrete id.
static REPORTED: Mutex<BTreeMap<&'static str, String>> = Mutex::new(BTreeMap::new());

fn reported() -> std::sync::MutexGuard<'static, BTreeMap<&'static str, String>> {
    REPORTED.lock().unwrap_or_else(PoisonError::into_inner)
}

fn lower(id: &str) -> String {
    bk_base::js::trim(id).to_lowercase()
}

/// The id without a provider prefix ("claude/", "anthropic/", a Copilot plan) or a route's bracket ("[1m]").
pub(crate) fn bare(id: &str) -> String {
    let text = lower(id);
    let text = BRACKET.replace(&text, "");
    text.rsplit('/').next().unwrap_or_default().to_owned()
}

/// The family of a bare alias ("opus", "claude/opus", "claude-opus-latest" give "opus"), else nothing.
pub fn alias_family(id: &str) -> Option<&'static str> {
    alias_of_bare(&bare(id))
}

fn alias_of_bare(name: &str) -> Option<&'static str> {
    let found = ALIAS.captures(name)?.get(1)?.as_str();
    FAMILIES.iter().find(|family| **family == found).copied()
}

/// True for an id that names a family but no generation: "opus", "claude/sonnet", "claude-haiku-latest".
pub fn is_family_alias(id: &str) -> bool {
    alias_family(id).is_some()
}

/// The Claude family of an alias or a concrete id ("claude-opus-5-5", "claude-3-5-sonnet"), else nothing.
pub fn model_family(id: &str) -> Option<&'static str> {
    let name = bare(id);
    if let Some(family) = alias_of_bare(&name) {
        return Some(family);
    }
    let found = CONCRETE.captures(&name)?;
    let family = found.get(1).or_else(|| found.get(2))?.as_str();
    FAMILIES.iter().find(|each| **each == family).copied()
}

/// A concrete Claude id written one way: no provider prefix, bracket or date stamp, dashes between
/// version digits ("anthropic/claude-opus-5.5[1m]" gives "claude-opus-5-5"). Any other id is returned
/// trimmed and otherwise untouched.
fn tidy(id: &str) -> String {
    let text = bk_base::js::trim(id);
    let name = bare(text);
    if !CONCRETE.is_match(&name) {
        return text.to_owned();
    }
    let dashed = DOTTED.replace_all(&name, "${1}-${2}");
    let unstamped = STAMP.replace(&dashed, "");
    DATED.replace(&unstamped, "").into_owned()
}

/// Notes what a provider's catalog said an alias stands for (Claude Code's resolvedModel). Only a
/// family alias with a concrete answer is kept; the latest answer wins.
pub fn note_model_alias(alias: &str, resolved: &str) {
    let Some(family) = alias_family(alias) else { return };
    if resolved.is_empty() || is_family_alias(resolved) {
        return;
    }
    let id = tidy(resolved);
    if model_family(&id) == Some(family) {
        reported().insert(family, id);
    }
}

/// Forgets the reported aliases (tests).
pub fn clear_model_aliases() {
    reported().clear();
}

/// The concrete id a family alias stands for, or nothing when nothing says: a provider's catalog
/// first, then the rate table's `claude-<family>-latest` alias.
pub fn resolve_alias(id: &str, table: Option<&RateTable>) -> Option<String> {
    let family = alias_family(id)?;
    if let Some(known) = reported().get(family) {
        return Some(known.clone());
    }
    let latest = table?.alias(&format!("claude-{family}-latest"))?;
    (!latest.is_empty() && !is_family_alias(latest)).then(|| tidy(latest))
}

/// What may say which model a recorded or chosen one really is.
#[derive(Clone, Copy, Default)]
pub struct Known<'a> {
    /// What the provider said really ran (an event's resolvedModel).
    pub resolved: Option<&'a str>,
    /// A provider catalog whose entries may carry `resolvedModel`.
    pub catalog: Option<&'a [Value]>,
    /// A rate table with its aliases.
    pub table: Option<&'a RateTable>,
}

/// The one id a recorded or chosen model goes by. An alias nothing resolves stays its bare family
/// name, so "opus" and "claude/opus" still agree.
///
/// `canonical_model_id("claude/opus")` is "claude-opus-5-5" once known, `("claude-haiku-4-5-20251001")`
/// is "claude-haiku-4-5", and `("gpt-6.2-sol")` stays itself.
pub fn canonical_model_id(id: &str, known: Known) -> String {
    let Known { resolved, catalog, table } = known;
    let resolved = resolved.filter(|resolved| !resolved.is_empty());
    if let Some(resolved) = resolved.filter(|resolved| !is_family_alias(resolved)) {
        return tidy(resolved);
    }
    let text = bk_base::js::trim(id);
    if text.is_empty() {
        return resolved.map_or_else(String::new, |resolved| canonical_model_id(resolved, Known { resolved: None, catalog, table }));
    }
    let Some(family) = alias_family(text) else { return tidy(text) };
    if let Some(catalog) = catalog {
        let name = bare(text);
        let wanted = lower(text);
        let entry = catalog.iter().find(|entry| {
            let said = entry.at("resolvedModel");
            truthy(said) && !is_family_alias(&text_of(said)) && (lower(&text_of(entry.at("id"))) == wanted || bare(&text_of(entry.at("id"))) == name)
        });
        if let Some(entry) = entry {
            return tidy(&text_of(entry.at("resolvedModel")));
        }
    }
    resolve_alias(text, table).unwrap_or_else(|| family.to_owned())
}
