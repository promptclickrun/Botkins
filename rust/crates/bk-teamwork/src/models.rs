//! Choosing the model of one ask or one subagent, and the delegation rules that govern the choice.
//!
//! Follows `validateSelection` (preferences.mjs), `resolveSubagentModel`, `withEffort` and
//! `defaultModel` (subagents.mjs), `dispatchModel` (teamwork.mjs), and the small checks of
//! orchestration.mjs and orchestration-tools.mjs that the two tools use.

use std::sync::Arc;

use bk_base::{Error, Json, Map, Result, Value, js, json};
use bk_core::Workspace;
use bk_models::model_ids::{Known, canonical_model_id};
use bk_state::State;

use crate::port::Router;

/// The patterns the Botkins Router can run a child with.
pub const ROUTER_PATTERNS: [&str; 3] = ["single", "cascade", "critique"];

/// The schema of `work_type`, which both tools take.
pub fn work_type_parameter() -> Value {
    json!({"type": "string", "maxLength": 160, "description": "Delegation rule category, e.g. code or audit."})
}

/// The schema of `confirm_override`.
pub fn override_parameter() -> Value {
    json!({"type": "boolean", "description": "Only on owner request, ask approval once for this model (required) and effort. Not a grant."})
}

fn is_token(value: &Value) -> bool {
    value.as_str().is_some_and(|text| {
        (1..=160).contains(&js::len(text)) && text.chars().all(|c| c.is_ascii_alphanumeric() || matches!(c, '_' | '.' | '/' | ':' | '@' | '+' | '~' | '-'))
    })
}

/// `workTypeField`: the work type of a call, which is nothing or a short identifier.
pub fn work_type_field(value: Option<&Value>) -> Result<Option<String>> {
    match value {
        None => Ok(None),
        Some(value) if is_token(value) => Ok(value.as_str().map(str::to_owned)),
        Some(_) => Err(Error::new("Orchestration rule: use a short identifier for the work type.")),
    }
}

/// `checkRules`: the rules a job was dispatched under are still the rules.
pub fn check_rules(state: &State, snapshot: &Value) -> Result<()> {
    let current = state.settings().at("orchestrationRules");
    if current != snapshot {
        return Err(Error::new("Delegation rules changed. Dispatch this job again."));
    }
    Ok(())
}

/// `provider/model`, the model part as the model itself rather than a family alias.
pub fn model_name(model: &Value) -> Option<String> {
    let id = model.filled("model")?;
    let provider = model.filled("provider").map(|provider| format!("{provider}/")).unwrap_or_default();
    Some(format!("{provider}{}", canonical_model_id(id, Known::default())))
}

fn selection_fits(entry: &Value, selection: &Value) -> bool {
    let provider = selection.filled("provider");
    let source = selection.filled("source");
    provider.is_none_or(|provider| entry.text("provider") == Some(provider)) && source.is_none_or(|source| entry.text("source") == Some(source))
}

/// A model and effort checked against the catalog. What the catalog doesn't offer fails here, so a
/// child never says it ran on something it didn't.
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

/// Every model that can be chosen.
pub async fn catalog(ws: &Arc<Workspace>) -> Result<Vec<Value>> {
    ws.engine().models(ws, Map::new()).await
}

/// `resolveSubagentModel`: a model named for one worker, against Botkins' catalog.
pub async fn resolve_subagent_model(ws: &Arc<Workspace>, router: &dyn Router, spec: Option<&Value>, effort: Option<&str>) -> Result<Option<Value>> {
    let Some(raw) = spec.and_then(Value::as_str).map(js::trim).filter(|raw| !raw.is_empty()) else { return Ok(None) };
    let all = catalog(ws).await?;
    let available: Vec<&Value> = all.iter().filter(|entry| entry.at("available") != &Value::Bool(false)).collect();
    let lower = raw.to_lowercase();
    let id = |entry: &&Value| entry.text("id").unwrap_or_default().to_lowercase();
    let matched = available
        .iter()
        .find(|entry| format!("{}/{}", js::string(entry.at("provider")), js::string(entry.at("id"))).to_lowercase() == lower)
        .or_else(|| {
            available
                .iter()
                .find(|entry| entry.filled("source").is_some_and(|source| format!("{source}/{}", js::string(entry.at("id"))).to_lowercase() == lower))
        })
        .or_else(|| available.iter().find(|entry| id(entry) == lower))
        .or_else(|| available.iter().find(|entry| entry.text("name").is_some_and(|name| name.to_lowercase() == lower)));
    // "router" (or "Botkins Router"): a pool model, as a routed chat would run it.
    if let Some(found) = matched.filter(|entry| entry.text("provider") == Some("botkins-router")) {
        let mut pool = found.as_object().cloned().unwrap_or_default();
        pool.insert("model".into(), "router".into());
        pool.insert("provider".into(), "botkins-router".into());
        return Ok(router.resolve(&Value::Object(pool)));
    }
    let Some(found) = matched else {
        let sample: Vec<String> =
            available.iter().take(12).map(|entry| format!("{}/{}", js::string(entry.at("provider")), js::string(entry.at("id")))).collect();
        let sample = if sample.is_empty() { "none".to_owned() } else { sample.join(", ") };
        return Err(Error::new(format!("Unknown subagent model \"{raw}\". Available models include: {sample}.")));
    };
    let mut chosen = Map::new();
    chosen.insert("provider".into(), found.at("provider").clone());
    chosen.insert("model".into(), found.at("id").clone());
    if found.truthy("source") {
        chosen.insert("source".into(), found.at("source").clone());
    }
    if let Some(effort) = effort {
        chosen.insert("reasoningEffort".into(), effort.into());
    }
    validate_selection(&all, &Value::Object(chosen)).map(Some)
}

/// A selection with this reasoning effort, when its model offers it. A model that doesn't fails
/// here, so a turn never says it ran at an effort it didn't. The router's virtual model is
/// resolved first.
pub async fn with_effort(ws: &Arc<Workspace>, router: &dyn Router, selection: &Value, effort: &str) -> Result<Value> {
    let real = if selection.text("provider") == Some("botkins-router") { router.resolve(selection) } else { Some(selection.clone()) };
    let Some(real) = real.filter(|real| real.truthy("model")) else { return Err(Error::new("Name a model to set reasoning_effort on.")) };
    let mut chosen = Map::new();
    chosen.insert("provider".into(), real.at("provider").clone());
    chosen.insert("model".into(), real.at("model").clone());
    if real.truthy("source") {
        chosen.insert("source".into(), real.at("source").clone());
    }
    chosen.insert("reasoningEffort".into(), effort.into());
    validate_selection(&catalog(ws).await?, &Value::Object(chosen))
}

/// The Default subagents model when it is set and still offered, else nothing (the parent chat's model).
pub async fn default_model(ws: &Arc<Workspace>, router: &dyn Router) -> Option<Value> {
    let configured = ws.read().settings().at("subagentModel").clone();
    if !configured.truthy("model") {
        return None;
    }
    // A Botkins Router default runs on a pool model.
    let chosen = if configured.text("provider") == Some("botkins-router") { router.resolve(&configured)? } else { configured };
    if !chosen.truthy("model") {
        return None;
    }
    // A default whose provider was switched off since: the parent's model, as with none set.
    validate_selection(&catalog(ws).await.ok()?, &chosen).ok()
}

/// `dispatchModel`: a model chosen for one ask (a name, with an effort) checked against the
/// catalog, or `base` with `effort` set.
pub async fn dispatch_model(ws: &Arc<Workspace>, router: &dyn Router, raw: Option<&str>, effort: Option<&str>, base: Option<&Value>) -> Result<Option<Value>> {
    let named = raw.map(js::trim).filter(|raw| !raw.is_empty());
    if named.is_none() && base.is_none() {
        return Ok(None);
    }
    let all = catalog(ws).await?;
    let mut picked: Value = if let Some(raw) = named {
        let lower = raw.to_lowercase();
        let live: Vec<&Value> =
            all.iter().filter(|entry| entry.at("available") != &Value::Bool(false) && entry.text("provider") != Some("botkins-router")).collect();
        let found = live
            .iter()
            .find(|entry| format!("{}/{}", js::string(entry.at("provider")), js::string(entry.at("id"))).to_lowercase() == lower)
            .or_else(|| live.iter().find(|entry| entry.text("id").unwrap_or_default().to_lowercase() == lower))
            .or_else(|| live.iter().find(|entry| entry.text("name").is_some_and(|name| name.to_lowercase() == lower)));
        let Some(found) = found else {
            return Err(Error::new(format!("Unknown model \u{201c}{}\u{201d} for this ask.", js::head(raw, 80))));
        };
        let mut picked = Map::new();
        picked.insert("provider".into(), found.at("provider").clone());
        picked.insert("model".into(), found.at("id").clone());
        if found.truthy("source") {
            picked.insert("source".into(), found.at("source").clone());
        }
        Value::Object(picked)
    } else {
        let base = base.cloned().unwrap_or(Value::Null);
        if base.text("provider") == Some("botkins-router") { router.resolve(&base).unwrap_or(Value::Null) } else { base }
    };
    if !picked.truthy("model") {
        return Ok(None);
    }
    if let (Some(effort), Some(map)) = (effort, picked.as_object_mut()) {
        map.insert("reasoningEffort".into(), effort.into());
    }
    validate_selection(&all, &picked).map(Some)
}

/// Refuses a field the tool doesn't take, and names the ones it does, so a model can call again
/// correctly.
pub fn only(tool: &str, args: &Value, fields: &[&str]) -> Result<()> {
    let extra: Vec<&str> = args.as_object().map(|map| map.keys().map(String::as_str).filter(|key| !fields.contains(key)).collect()).unwrap_or_default();
    if extra.is_empty() {
        return Ok(());
    }
    Err(Error::new(format!("{tool} doesn't take {}. It accepts: {}.", extra.join(", "), fields.join(", "))))
}
