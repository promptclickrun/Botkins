//! What is known about a model (`modeldetails.mjs`): how much it can read at once, how long a reply
//! can be, whether it takes pictures and tools, and the like.
//!
//! Every value comes from the provider that serves the model: its listing, its own catalog file,
//! what its tool reported after a turn, or (Claude only) the table Anthropic publishes. A value
//! nobody stated is left out. Nothing here is a default, and nothing may become one: a wrong number
//! here is shown to a person as a fact, and is what a chat's context meter counts to.

use std::{fs, path::PathBuf, sync::LazyLock};

use bk_base::{Json, Map, Value, js, json::number};
use regex::Regex;

use crate::util::entries;

/// Tokens, when the value is a whole number above zero.
fn tokens(value: &Value) -> Option<f64> {
    value.as_f64().filter(|tokens| tokens.is_finite() && tokens.fract() == 0.0 && *tokens > 0.0)
}

/// The text cut to `most` units, when it has something in it.
fn line(value: &Value, most: usize) -> Option<String> {
    let text = js::trim(value.as_str()?);
    (!text.is_empty()).then(|| js::head(text, most).to_owned())
}

/// The details given, with everything that isn't a real value left out. The fields are
/// `contextWindow`, `maxPrompt` (a request's limit where the provider names one below the window),
/// `maxOutput`, `vision`, `tools`, `effortNotes` (thinking level to the provider's own line),
/// `description`, `knowledge` (its cut-off as the provider writes it), `vendor` and `tier`.
pub fn model_details(raw: &Value) -> Map {
    let mut notes = Map::new();
    for (effort, note) in entries(raw.at("effortNotes")) {
        if let Some(note) = line(note, 200) {
            notes.insert(effort, note.into());
        }
    }
    let mut out = Map::new();
    for key in ["contextWindow", "maxPrompt", "maxOutput"] {
        if let Some(count) = tokens(raw.at(key)) {
            out.insert(key.into(), number(count));
        }
    }
    for key in ["vision", "tools"] {
        if let Some(flag) = raw.flag(key) {
            out.insert(key.into(), flag.into());
        }
    }
    if !notes.is_empty() {
        out.insert("effortNotes".into(), Value::Object(notes));
    }
    for (key, most) in [("description", 400), ("knowledge", 40), ("vendor", 60), ("tier", 40)] {
        if let Some(text) = line(raw.at(key), most) {
            out.insert(key.into(), text.into());
        }
    }
    out
}

/// What a chat's context meter counts to for a model: the most a request may hold. That is the
/// provider's prompt limit where it names one, else the model's window. Nothing when neither is known.
pub fn meter_limit(model: &Value) -> Option<f64> {
    tokens(model.at("maxPrompt")).or_else(|| tokens(model.at("contextWindow")))
}

const M: i64 = 1_000_000;

/// Anthropic's published limits and knowledge cut-offs, by model id
/// (<https://platform.claude.com/docs/en/about-claude/models/overview>, read 19 November 2026).
/// Used for a Claude model until Claude Code has reported the model's limits on this person's own
/// plan, which then count instead. A model that isn't in the table gets nothing from it.
fn published(id: &str) -> Option<Vec<(&'static str, Value)>> {
    let large = || vec![("contextWindow", M.into()), ("maxOutput", 128_000.into())];
    let current = || {
        let mut now = large();
        now.extend([("knowledge", "Jun 2026".into()), ("vision", true.into()), ("tools", true.into())]);
        now
    };
    let older = |window: i64, most: i64| vec![("contextWindow", window.into()), ("maxOutput", most.into())];
    Some(match id {
        "claude-fable-5-2" | "claude-opus-5-5" | "claude-sonnet-5-5" | "claude-haiku-5-5" => current(),
        "claude-mythos-5-2" | "claude-fable-5-1" | "claude-mythos-5-1" | "claude-fable-5" | "claude-mythos-5" | "claude-opus-5" | "claude-opus-4-8"
        | "claude-opus-4-7" | "claude-opus-4-6" | "claude-sonnet-5" | "claude-sonnet-4-6" => large(),
        "claude-opus-4-5" | "claude-sonnet-4-5" | "claude-haiku-4-5" | "claude-sonnet-4" => older(200_000, 64_000),
        "claude-opus-4-1" | "claude-opus-4" => older(200_000, 32_000),
        _ => return None,
    })
}

static BRACKET: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"\[[^\]]*\]$").expect("a fixed pattern"));
static DATED: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"-[0-9]{8}$").expect("a fixed pattern"));

/// A Claude model's id without what Claude Code and dated snapshots add to it ("[1m]", "-20251101").
pub fn claude_model_id(id: &str) -> String {
    let text = BRACKET.replace(id, "");
    DATED.replace(&text, "").to_lowercase()
}

/// What Anthropic publishes about a Claude model, or nothing for a model its table doesn't have.
pub fn claude_published(id: &str) -> Map {
    published(&claude_model_id(id)).map(|fields| fields.into_iter().map(|(key, value)| (key.to_owned(), value)).collect()).unwrap_or_default()
}

/// The limits a provider's own tool reported for a model after a turn, kept in a file so they are
/// known the next time the app starts: `{ [model]: { contextWindow?, maxOutput?, maxPrompt? } }`.
/// Without a file (a test, a trial run) they are kept for this run only.
#[derive(Debug, Default)]
pub struct ReportedLimits {
    file: Option<PathBuf>,
    known: Map,
}

fn clean(limits: &Value) -> Map {
    let details = model_details(limits);
    ["contextWindow", "maxOutput", "maxPrompt"].into_iter().filter_map(|key| details.get(key).map(|value| (key.to_owned(), value.clone()))).collect()
}

impl ReportedLimits {
    pub fn new(file: Option<PathBuf>) -> Self {
        let mut me = Self { file, known: Map::new() };
        if let Some(saved) = me.file.as_ref().and_then(|file| fs::read_to_string(file).ok()).and_then(|text| serde_json::from_str::<Value>(&text).ok()) {
            for (model, limits) in entries(&saved) {
                let kept = clean(limits);
                if !kept.is_empty() {
                    me.known.insert(model, Value::Object(kept));
                }
            }
        }
        me
    }

    /// What was reported for a model, or nothing.
    pub fn for_model(&self, model: &str) -> Map {
        self.known.get(model).and_then(Value::as_object).cloned().unwrap_or_default()
    }

    /// Takes a report. Gives true when it said something new.
    pub fn note(&mut self, model: &str, limits: &Value) -> bool {
        if model.is_empty() {
            return false;
        }
        let mut next = self.for_model(model);
        next.extend(clean(limits));
        if next.is_empty() {
            return false;
        }
        let same = self.known.get(model).is_some_and(|held| js::stringify(held) == js::stringify(&Value::Object(next.clone())));
        if same {
            return false;
        }
        self.known.insert(model.to_owned(), Value::Object(next));
        if let Some(file) = &self.file {
            // Kept for this run when the file can't be written.
            let _ = file.parent().map(fs::create_dir_all);
            let _ = fs::write(file, js::stringify_indented(&Value::Object(self.known.clone()), 2));
        }
        true
    }
}
