//! What comes with a message, checked.
//!
//! The apps, the features and the queue all pass a message's options as the JSON the apps send
//! (`attachments`, `quote`, `author`, `taskId`). These are the rules for the ones that are kept.

use std::sync::LazyLock;

use bk_base::{Error, Json, JsonMut, Map, Result, Value, js, json, refuse};
use bk_core::rules;
use regex::Regex;

/// The most text of a message, and of a task's brief.
pub const MESSAGE_CHARS: usize = 32_000;
pub const TASK_CHARS: usize = 150_000;
const QUOTE_CHARS: usize = 4000;

/// Refuses a message that is empty or too long. The text itself is kept as it was typed.
pub fn message_text(text: &str, max: usize) -> Result<String> {
    rules::text_field(&text.into(), max, "message")?;
    Ok(text.to_owned())
}

/// The sender's own id for a message, which only ties a bubble to its echo.
pub fn client_message_id(options: &impl Json) -> Option<&str> {
    let fits = |id: &&str| (1..=80).contains(&id.len()) && id.bytes().all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'_' | b'-'));
    options.text("clientMessageId").filter(fits)
}

/// The names the composer marked in the text ("/deploy", "@Glory", "#Roadmap"). A sender can't add a
/// word that isn't there.
pub fn prompt_tags(text: &str, tags: &Value) -> Vec<String> {
    static TAG: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^[/@#]\S[^\r\n]*$").expect("a fixed pattern"));
    let mut kept: Vec<String> = Vec::new();
    for tag in tags.as_array().into_iter().flatten().take(64).filter_map(Value::as_str) {
        let escaped = || tag.chars().flat_map(|c| matches!(c, '[' | ']' | '\\').then_some('\\').into_iter().chain([c])).collect::<String>();
        let said = text.contains(tag) || (tag.starts_with('#') && text.contains(&escaped()));
        if js::len(tag) <= 512 && TAG.is_match(tag) && said && !kept.iter().any(|held| held == tag) {
            kept.push(tag.to_owned());
        }
    }
    kept
}

pub fn quote(options: &impl Json) -> Option<String> {
    options.text("quote").map(js::trim).filter(|quote| !quote.is_empty()).map(|quote| js::head(quote, QUOTE_CHARS).to_owned())
}

/// The bot that wrote a prompt which runs as the person's, for display only. A real sender's mark
/// always wins.
pub fn handoff(options: &impl Json) -> Option<Value> {
    let from = options.at("handoffFrom");
    let real = options.truthy("from") || options.truthy("agentOrigin");
    if real || from.text("kind") != Some("bot") || from.text("via") != Some("thread") {
        return None;
    }
    let (bot, name) = (from.text("botId")?, from.text("name")?);
    let mut mark = Map::new();
    mark.put("kind", "bot");
    mark.put("botId", bot);
    mark.put("name", name);
    mark.set("chatId", from.text("chatId"));
    mark.put("via", "thread");
    Some(Value::Object(mark))
}

/// The agent the person picked for one message of a project's chat: `{ botId, model? }`.
pub fn project_agent(value: &Value) -> Result<Option<Map>> {
    if value.is_null() {
        return Ok(None);
    }
    let Some(bot) = value.filled("botId").filter(|id| js::len(id) <= 256) else { refuse!("Choose the agent for this message.") };
    let mut agent = Map::new();
    agent.put("botId", bot);
    let model = value.at("model");
    if !model.is_null() {
        let Some(name) = model.filled("model") else { refuse!("Choose a model for this message, or none.") };
        let mut choice = Map::new();
        choice.put("model", js::head(name, 200));
        for key in ["provider", "source", "reasoningEffort"] {
            choice.set(key, model.filled(key).filter(|value| js::len(value) <= 200));
        }
        agent.put("model", Value::Object(choice));
    }
    Ok(Some(agent))
}

/// A model choice as a task or a routed job hands it on, or nothing when it isn't one.
pub fn model_choice(value: &Value) -> Option<Map> {
    let field = |key: &str, max: usize| value.filled(key).filter(|text| js::len(text) <= max);
    let (model, provider) = (field("model", 200)?, field("provider", 60).filter(|provider| *provider != "botkins-router")?);
    let mut choice = Map::new();
    choice.put("provider", provider);
    choice.put("model", model);
    choice.set("source", field("source", 60));
    choice.set("reasoningEffort", field("reasoningEffort", 20));
    Some(choice)
}

pub const ROUTER_LEVELS: [&str; 3] = ["lite", "balanced", "ultra"];
const ROUTER_DEPTH: i64 = 8;

/// The router's policy that routed work hands on to what it starts, or nothing when it isn't one.
pub fn router_policy(value: &Value) -> Option<Map> {
    let level = value.text("level").filter(|level| ROUTER_LEVELS.contains(level))?;
    let job = value.filled("job").filter(|job| js::len(job) <= 80)?;
    let depth = js::integer(value.at("depth")).filter(|depth| *depth >= 0).map_or(0, |depth| depth.min(ROUTER_DEPTH));
    json!({"level": level, "job": job, "depth": depth}).as_object().cloned()
}

/// The files of a message: at most ten, each still there. Gives them as they are kept.
pub fn attachments(value: &Value) -> Result<Vec<Value>> {
    bk_talk::canvas::validate_attachments(value)
}

/// What a value says when it is there, else nothing.
pub fn present(value: &Value) -> Option<Value> {
    (!value.is_null()).then(|| value.clone())
}

/// Text that has something in it.
pub(crate) fn filled_text(value: &Value) -> Option<String> {
    value.as_str().filter(|text| !text.is_empty()).map(str::to_owned)
}

pub fn unavailable() -> Error {
    Error::new("Chat unavailable or already working")
}
