//! Which models can control a computer, and which connection each belongs to.
//!
//! Live-only models stay out of chat, routing and failover. The person chooses an id; only this host decides which connection it belongs
//! to. Follows computer-models.mjs and the model resolving of workspace.mjs.

use std::sync::Arc;

use bk_base::{Error, Json, Map, Result, Value, js, json};
use bk_core::Workspace;

use crate::Neighbours;

/// The id of ChatGPT's real-time model, which only the person's subscription can run.
pub const CHATGPT_LIVE: &str = "chatgpt-realtime";
/// The provider of Gemini's live models.
pub const GEMINI: &str = "gemini-live";

fn row(provider: &str, provider_name: &str, id: &str, name: &str, description: &str) -> Map {
    let mut row = Map::new();
    for (key, value) in [("provider", provider), ("providerName", provider_name), ("id", id), ("name", name), ("description", description)] {
        row.insert(key.into(), value.into());
    }
    row.insert("efforts".into(), json!([]));
    for key in ["vision", "tools", "available", "computerDuplex"] {
        row.insert(key.into(), true.into());
    }
    row
}

/// The catalog with the live computer models first, and nothing of the catalog they stand in for.
pub async fn computer_catalog(neighbours: &Neighbours, catalog: Vec<Value>) -> Vec<Value> {
    let mut extra: Vec<Value> = Vec::new();
    for provider in neighbours.providers.enabled() {
        if provider.connected {
            extra.extend(provider.computer_models.iter().cloned());
        }
        if provider.id == "codex" && neighbours.chatgpt.computer() {
            let status = neighbours.providers.status(&provider.id).await;
            // Reading the status is what learns how the account is paid, so the row is read again.
            let metered = neighbours.providers.enabled().into_iter().find(|row| row.id == provider.id).and_then(|row| row.metered);
            if status.is_some_and(|status| json::truthy(status.at("connected")) && json::truthy(status.at("installed"))) && metered == Some(false) {
                let mut chatgpt = row(&provider.id, "ChatGPT", CHATGPT_LIVE, "ChatGPT Realtime", "Subscription · checks screen support on connection");
                chatgpt.insert("computerProbe".into(), true.into());
                extra.push(Value::Object(chatgpt));
            }
        }
    }
    if neighbours.voice.has_key("gemini") {
        for (id, name) in neighbours.voice.live_models("gemini").await {
            extra.push(Value::Object(row(GEMINI, "Gemini Live", &id, &name, "Two-way screen and commands · uses the Gemini connection in Voice")));
        }
    }
    let key = |model: &Value| format!("{}/{}", js::string(model.at("provider")), js::string(model.at("id")));
    let keys: Vec<String> = extra.iter().map(key).collect();
    let mut all = extra;
    all.extend(catalog.into_iter().filter(|model| !keys.contains(&key(model))));
    all
}

/// How a model is spoken to live: "gemini-live", "chatgpt-rtc" or "realtime-events", or none when it can't be.
pub fn computer_protocol(neighbours: &Neighbours, choice: Option<&Value>) -> Option<&'static str> {
    let choice = choice?;
    let (model, provider) = (choice.filled("model")?, choice.filled("provider")?);
    if provider == GEMINI {
        return Some("gemini-live");
    }
    if provider == "codex" && model == CHATGPT_LIVE {
        return Some("chatgpt-rtc");
    }
    neighbours
        .providers
        .computer_models(provider)
        .iter()
        .any(|entry| {
            entry.text("id") == Some(model) && json::truthy(entry.at("computerDuplex")) && json::truthy(entry.at("vision")) && json::truthy(entry.at("tools"))
        })
        .then_some("realtime-events")
}

fn selection_fits(entry: &Value, selection: &Value) -> bool {
    let provider = selection.filled("provider");
    let source = selection.filled("source");
    provider.is_none_or(|provider| entry.text("provider") == Some(provider)) && source.is_none_or(|source| entry.text("source") == Some(source))
}

/// A model and effort checked against the catalog (`validateSelection` of preferences.mjs): what the catalog doesn't offer fails here.
pub fn validate_selection(catalog: &[Value], selection: &Value) -> Result<Value> {
    let wanted = selection.filled("model");
    let found = wanted
        .and_then(|model| catalog.iter().find(|entry| entry.text("id") == Some(model) && selection_fits(entry, selection)))
        .or_else(|| wanted.and_then(|model| catalog.iter().find(|entry| entry.text("resolvedModel") == Some(model) && selection_fits(entry, selection))));
    let Some(found) = found.filter(|entry| entry.truthy("available")) else {
        return Err(Error::new("That model is unavailable in your account."));
    };
    if !selection.at("reasoningEffort").is_null() && selection.has("reasoningEffort") {
        let effort = selection.at("reasoningEffort");
        if !found.list("efforts").contains(effort) {
            return Err(Error::new(format!("That thinking level is unavailable for {}.", js::string(found.at("name")))));
        }
    }
    let mut out = Map::new();
    out.insert("model".into(), found.at("id").clone());
    if found.truthy("provider") {
        out.insert("provider".into(), found.at("provider").clone());
    }
    if found.truthy("source") {
        out.insert("source".into(), found.at("source").clone());
    }
    if selection.truthy("reasoningEffort") {
        out.insert("reasoningEffort".into(), selection.at("reasoningEffort").clone());
    }
    Ok(Value::Object(out))
}

/// The model a computer task uses: standard and live use the same one, matched by its exact catalog id, never by a replacement or an alias.
pub async fn resolve_computer_use_model(ws: &Arc<Workspace>, neighbours: &Neighbours, chat_model: Option<&Value>) -> Result<Value> {
    let configured = ws.read().settings().at("computerUseModel").clone();
    let choice = if configured.is_null() { chat_model.cloned().unwrap_or(Value::Null) } else { configured };
    let unavailable = || Error::new("That computer-use model is unavailable in your account.");
    let mut options = Map::new();
    options.insert("computerUse".into(), true.into());
    let catalog = || async { ws.engine().models(ws, options.clone()).await };
    if choice.text("provider") == Some(GEMINI) {
        let models: Vec<Value> = catalog()
            .await?
            .into_iter()
            .filter(|model| model.text("provider") == Some(GEMINI) && model.at("id") == choice.at("model") && json::truthy(model.at("computerDuplex")))
            .collect();
        return validate_selection(&models, &choice);
    }
    let provider = choice.filled("provider").map(str::to_owned).or_else(|| neighbours.providers.default_provider());
    let (Some(model), Some(provider)) = (choice.filled("model"), provider.filter(|provider| neighbours.providers.is_enabled(provider))) else {
        return Err(unavailable());
    };
    let all = catalog().await?;
    let entry = all.iter().find(|entry| {
        entry.text("id") == Some(model)
            && entry.text("provider") == Some(provider.as_str())
            && (!json::truthy(choice.at("source")) || entry.at("source") == choice.at("source"))
    });
    let Some(entry) = entry
        .filter(|entry| entry.at("enabled") != &Value::Bool(false) && entry.at("disabled") != &Value::Bool(true) && neighbours.providers.is_enabled(&provider))
    else {
        return Err(unavailable());
    };
    validate_selection(std::slice::from_ref(entry), &choice)
}

/// The Decision model that live computer use needs, checked: computer use is on, one is chosen, and it has an endpoint a live task may use.
pub fn require_computer_use_decision_model(neighbours: &Neighbours, settings: &Value) -> Result<Value> {
    if settings.at("computerUse") != &Value::Bool(true) {
        return Err(Error::new("Turn on Computer use on this computer first."));
    }
    if !json::truthy(settings.at("decisionModel")) {
        return Err(Error::new("Choose a Decision model in Settings before turning on live computer use."));
    }
    let choice = neighbours.decisions.check(settings.at("decisionModel"))?;
    if !neighbours.decisions.endpoint(&choice) {
        return Err(Error::new("The Decision model needs HTTPS or a loopback endpoint for live computer use."));
    }
    Ok(choice)
}
