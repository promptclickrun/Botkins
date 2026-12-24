//! Card Studio's owner review of a recipe draft (`link/recipe-drafts.mjs`): which buttons a draft
//! can link to a workflow, what the owner may say about it, and the short-lived review a draft goes
//! through before it is installed. The real host and the demo computer use the same checks.

use std::{collections::HashSet, sync::Arc};

use base64::Engine as _;
use bk_base::{Json, Result, Value, js, refuse};
use parking_lot::Mutex;
use regex::Regex;
use serde_json::json;
use sha2::{Digest, Sha256};
use std::sync::LazyLock;

use crate::{
    library::hex,
    prefs::Preferences,
    recipe::{
        LIMITS, ValidateOptions, canonical_recipe_json, format_recipe_errors, parse_recipe_id, recipe_studio_transition, resolve_recipe_studio, validate_recipe,
    },
    util::{entries, js_regex},
};

const REVIEW_MS: i64 = 10 * 60 * 1000;
const MAX_REVIEWS: usize = 64;

static EVENT: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^[a-z][a-z0-9_.:-]{0,127}$", false));
static HOST_EVENT: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^(?:payment|goal_letter_mark_read)(?:$|[_.:-])", false));
static WORKFLOW_ID: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^[\w.-]{1,128}$", false));
static HIDDEN_NAME: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]").expect("a fixed pattern"));
static DRAFT_TOKEN: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^draft_[A-Za-z0-9_-]{32}$", false));
static SHA256: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^[a-f0-9]{64}$", false));
static BOT_ID: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^[\w.-]{1,128}$", false));
static DRAFT_EVENT: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^[a-z][a-z0-9_.:-]*$", false));
static PRIVILEGED_EVENT: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^(?:exec|shell|eval|system)(?:[_.:-]|$)", false));

fn digest(text: &str) -> String {
    hex(&Sha256::digest(text.as_bytes()))
}

/// A button of a recipe a workflow may be linked to: the component and the event it sends.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Button {
    pub source: String,
    pub event: String,
}

/// The fixed buttons reachable in the sample view. A hidden control, a template row, a modal opener
/// and a local state transition must never double as a workflow request.
pub fn recipe_buttons(recipe: &Value, data: &Value, state_id: Option<&Value>) -> Result<Vec<Button>> {
    // Workflow grants may point to a button in a pre-migration installed recipe.
    let components = resolve_recipe_studio(recipe, data, state_id, &ValidateOptions { allowed_publishers: None, stored: true })?;
    // A later component with the same id wins, as it does in a map.
    let by_id = |id: &str| components.iter().rev().find(|c| c.text("id") == Some(id));
    let openers: HashSet<&str> = components.iter().filter(|c| c.text("component") == Some("Modal")).filter_map(|c| c.text("trigger")).collect();
    let mut visible: Vec<String> = vec!["root".to_owned()];
    let mut events = Vec::new();
    let mut at = 0;
    while at < visible.len() {
        let source = visible[at].clone();
        at += 1;
        let Some(comp) = by_id(&source) else { continue };
        if matches!(comp.text("component"), Some("Card" | "Column" | "Row" | "List")) {
            let mut add = |id: &str| {
                if !visible.iter().any(|held| held == id) {
                    visible.push(id.to_owned());
                }
            };
            if let Some(child) = comp.text("child").filter(|child| !child.is_empty()) {
                add(child);
            }
            if let Some(Value::Array(children)) = comp.get("children") {
                for child in children.iter().filter_map(Value::as_str) {
                    add(child);
                }
            }
        }
        if comp.text("component") == Some("Button")
            && !openers.contains(source.as_str())
            && !comp.truthy("disabled")
            && let Some(event) = comp.at("action").at("event").text("name")
            && EVENT.is_match(event)
            && !HOST_EVENT.is_match(event)
            && recipe_studio_transition(recipe, &source, event).is_none()
        {
            events.push(Button { source: source.clone(), event: event.to_owned() });
        }
    }
    Ok(events)
}

/// A workflow a recipe's button may start: enabled, with a manual trigger that asks for nothing.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ManualWorkflow {
    pub id: String,
    pub name: String,
    pub trigger_node_id: String,
    /// What the owner reviewed: changes when the workflow is edited.
    pub revision: String,
}

/// Whether a workflow may be linked. `runManual` also accepts paused workflows and falls back to
/// other triggers; this never relies on that. `updatedAt` is the host's edit revision, not the last run.
pub fn manual_recipe_workflow(workflow: &Value) -> Option<ManualWorkflow> {
    if workflow.get("enabled") != Some(&Value::Bool(true)) {
        return None;
    }
    let nodes = workflow.get("nodes")?.as_array()?;
    let id = workflow.text("id").filter(|id| WORKFLOW_ID.is_match(id))?;
    let name = workflow.text("name").filter(|name| !js::trim(name).is_empty() && !HIDDEN_NAME.is_match(name))?;
    let trigger = nodes.iter().find(|node| node.text("kind") == Some("trigger") && node.text("triggerKind") == Some("manual"))?;
    let trigger_id = trigger.get("id").filter(|id| bk_base::json::truthy(id))?;
    match trigger.at("config").get("inputs") {
        None | Some(Value::Null) => {}
        Some(Value::Array(inputs)) if !inputs.iter().any(|input| input.truthy("required")) => {}
        _ => return None,
    }
    let revision = digest(&js::stringify(&json!([id, name, workflow.get("updatedAt"), trigger_id])));
    Some(ManualWorkflow { id: id.to_owned(), name: name.to_owned(), trigger_node_id: js::string(trigger_id), revision })
}

fn selection(value: &Value) -> Result<Value> {
    let Some(fields) = value.as_object().filter(|fields| fields.len() == 3) else { refuse!("Choose a button and a workflow from this review.") };
    let mut out = bk_base::Map::new();
    for key in ["source", "event", "workflowId"] {
        let Some(text) = fields.get(key).and_then(Value::as_str).filter(|text| !text.is_empty() && js::len(text) <= 128) else {
            refuse!("Choose a button and a workflow from this review.")
        };
        out.insert(key.into(), Value::String(text.to_owned()));
    }
    Ok(Value::Object(out))
}

/// What the owner may say about a recipe: a hint of up to 2000 characters and the bots, which have
/// to be ids of this computer. Anything else is dropped.
pub fn recipe_preferences(input: &Value) -> Result<Preferences> {
    let usage = match input.get("usage") {
        None | Some(Value::Null) => None,
        Some(Value::String(text)) if js::len(text) <= 2000 && !text.contains('\0') => Some(text.as_str()),
        Some(_) => refuse!("Give usage guidance of up to 2000 characters."),
    };
    let bot_ids: Vec<String> = match input.get("botIds") {
        None => Vec::new(),
        Some(Value::Array(list)) if list.len() <= 256 && list.iter().all(|item| item.as_str().is_some_and(|text| BOT_ID.is_match(text))) => {
            let mut out: Vec<String> = Vec::new();
            for item in list.iter().filter_map(Value::as_str) {
                if !out.iter().any(|held| held == item) {
                    out.push(item.to_owned());
                }
            }
            out
        }
        Some(_) => refuse!("Choose bots on this computer."),
    };
    Ok(Preferences { usage: usage.map(js::trim).filter(|text| !text.is_empty()).map(str::to_owned), bot_ids, binding: None })
}

/// The arguments of a draft call, held to their shape. Gives them as the call goes on with them.
pub fn recipe_draft_args(method: &str, args: &[Value]) -> Result<Vec<Value>> {
    let value = args.first().unwrap_or(&Value::Null);
    match method {
        "market.recipeDraftPreview" => match value.as_str() {
            Some(text) if args.len() == 1 && !js::trim(text).is_empty() && text.len() <= LIMITS.max_recipe_bytes => Ok(vec![value.clone()]),
            _ => refuse!("Choose a recipe JSON file of up to 96 KiB."),
        },
        "market.recipeDraftExport" => match value.as_str() {
            Some(text)
                if args.len() == 1
                    && parse_recipe_id(&Value::String(if text.contains('/') { text.to_owned() } else { format!("botkins/{text}") })).is_some() =>
            {
                Ok(vec![value.clone()])
            }
            _ => refuse!("Choose a valid recipe to export."),
        },
        "market.recipeDraftInstall" => {
            if args.len() > 2 || !value.as_str().is_some_and(|token| DRAFT_TOKEN.is_match(token)) {
                refuse!("Review the recipe before installing it.");
            }
            let empty = json!({});
            let options = match args.get(1) {
                None => &empty,
                Some(options) => options,
            };
            let valid = options.as_object().is_some_and(|fields| fields.keys().all(|key| ["usage", "botIds", "ifMatch", "workflow"].contains(&key.as_str())));
            if !valid {
                refuse!("Check the recipe install options.");
            }
            let if_match = options.get("ifMatch");
            if if_match.is_some_and(|if_match| !if_match.as_str().is_some_and(|text| SHA256.is_match(text))) {
                refuse!("Review the recipe again before replacing it.");
            }
            let mut out = recipe_preferences(options)?.to_value();
            if let (Some(if_match), Some(fields)) = (if_match, out.as_object_mut()) {
                fields.insert("ifMatch".into(), if_match.clone());
            }
            if let (Some(workflow), Some(fields)) = (options.get("workflow"), out.as_object_mut()) {
                fields.insert("workflow".into(), selection(workflow)?);
            }
            Ok(vec![value.clone(), out])
        }
        _ => refuse!("Unknown recipe draft call."),
    }
}

/// Open data schemas can carry arbitrary nested objects. Even in those, a sample is never an action,
/// a function call, or a reference to something in the owner's vault.
fn check_draft_values(value: &Value, sample: bool) -> Result<()> {
    let children: Vec<(String, &Value)> = match value {
        Value::Object(fields) => entries(fields).into_iter().map(|(key, child)| (key.clone(), child)).collect(),
        Value::Array(items) => items.iter().enumerate().map(|(index, child)| (index.to_string(), child)).collect(),
        _ => return Ok(()),
    };
    for (key, child) in children {
        let descriptor = (child.is_object() || child.is_array()) && ["event", "onAction", "submitAction", "dismissAction"].contains(&key.as_str());
        if key == "$credential" || (sample && (key == "@call" || descriptor)) {
            refuse!("{}: {key} is not allowed in a recipe draft.", if sample { "/sampleData" } else { "/components" });
        }
        if !sample
            && key == "event"
            && let Some(name) = child.text("name")
            && (!DRAFT_EVENT.is_match(name) || PRIVILEGED_EVENT.is_match(name))
        {
            refuse!("Use a lower-case, non-privileged event name.");
        }
        check_draft_values(child, sample)?;
    }
    Ok(())
}

/// A recipe a draft or a file brings, checked for this computer.
pub fn checked_recipe(input: &Value, catalog_version: i64) -> Result<Value> {
    let checked = validate_recipe(input, &ValidateOptions::default());
    let Some(recipe) = checked.recipe else { refuse!("Invalid recipe: {}", format_recipe_errors(&checked.errors)) };
    if recipe.get("minCatalogVersion").and_then(Value::as_f64).is_some_and(|min| min > catalog_version as f64) {
        refuse!("Update this computer to use that recipe.");
    }
    check_draft_values(recipe.at("sampleData"), true)?;
    check_draft_values(recipe.at("components"), false)?;
    Ok(recipe)
}

/// What the reviews need to know of this computer.
pub trait Around: Send + Sync {
    /// Who this host is, so a review can't be used on another.
    fn host_id(&self) -> String;
    /// The recipe installed under this id and what the owner said about it, workflow grant included.
    fn current(&self, id: &str) -> Result<Option<Current>>;
    /// The ids of the bots on this computer.
    fn bot_ids(&self) -> Vec<String>;
    /// Every workflow as the workflows list gives them; `None` when the computer has no workflows,
    /// and then a draft's buttons can't be linked.
    fn workflows(&self) -> Option<Vec<Value>> {
        None
    }
}

/// The recipe a draft would replace, as it was reviewed.
#[derive(Clone, Debug, PartialEq)]
pub struct Current {
    pub sha256: String,
    pub preferences: Preferences,
}

struct Review {
    host_id: String,
    expires_at: i64,
    canonical: String,
    sha256: String,
    current: Option<Current>,
    choices: Vec<ManualWorkflow>,
}

/// A draft that passed review and may now be saved.
#[derive(Clone, Debug)]
pub struct Reviewed {
    pub envelope: Value,
    pub sha256: String,
    pub if_match: Option<String>,
    pub preferences: Preferences,
}

/// The reviews of drafts that wait for their owner: at most 64, each good for ten minutes.
pub struct RecipeDraftReviews {
    around: Arc<dyn Around>,
    now: Arc<dyn Fn() -> i64 + Send + Sync>,
    catalog_version: i64,
    reviews: Mutex<Vec<(String, Review)>>,
}

impl RecipeDraftReviews {
    pub fn new(around: Arc<dyn Around>, now: Arc<dyn Fn() -> i64 + Send + Sync>, catalog_version: i64) -> Self {
        Self { around, now, catalog_version, reviews: Mutex::new(Vec::new()) }
    }

    /// Checks a draft and holds it for review. A file can name a publisher, but can never install as
    /// one or supply permissions: it is always `local/<slug>` by "You".
    pub fn preview(&self, json: &Value, agent: bool) -> Result<Value> {
        recipe_draft_args("market.recipeDraftPreview", std::slice::from_ref(json))?;
        let source = checked_recipe(json, self.catalog_version)?;
        let slug = parse_recipe_id(source.at("id")).map(|id| id.slug).unwrap_or_default();
        let mut local = source.clone();
        if let Some(fields) = local.as_object_mut() {
            fields.insert("id".into(), Value::String(format!("local/{slug}")));
            fields.insert("author".into(), json!({ "id": "local", "name": "You" }));
        }
        let envelope = checked_recipe(&local, self.catalog_version)?;
        let canonical = canonical_recipe_json(&envelope);
        let sha256 = digest(&canonical);
        let current = self.around.current(envelope.text("id").unwrap_or_default())?;
        if agent && current.as_ref().is_some_and(|current| current.preferences.binding.as_ref().is_some_and(bk_base::json::truthy)) {
            refuse!("Replace a workflow-linked recipe in Card Studio on your phone or computer.");
        }
        let workflows = if agent { None } else { self.around.workflows() };
        let events = match workflows {
            Some(_) => recipe_buttons(&envelope, envelope.at("sampleData"), None)?,
            None => Vec::new(),
        };
        let choices: Vec<ManualWorkflow> = match (events.is_empty(), self.around.workflows()) {
            (false, Some(list)) => list.iter().filter_map(manual_recipe_workflow).collect(),
            _ => Vec::new(),
        };
        let now = (self.now)();
        let token = format!("draft_{}", base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(bk_base::random_bytes::<24>()));
        {
            let mut reviews = self.reviews.lock();
            reviews.retain(|(_, review)| review.expires_at > now);
            if reviews.len() >= MAX_REVIEWS {
                reviews.remove(0);
            }
            // The bytes are kept, not the object handed to the client. The scope is pinned too.
            reviews.push((
                token.clone(),
                Review {
                    host_id: self.around.host_id(),
                    expires_at: now + REVIEW_MS,
                    canonical,
                    sha256: sha256.clone(),
                    current: current.clone(),
                    choices: choices.clone(),
                },
            ));
        }
        let mut out = json!({ "reviewToken": token, "envelope": envelope, "sha256": sha256 });
        if let Some(fields) = out.as_object_mut() {
            if let Some(current) = &current {
                fields.insert("existingSha256".into(), Value::String(current.sha256.clone()));
                if !agent {
                    fields.insert("existingPreferences".into(), current.preferences.without_binding().to_value());
                }
            }
            if !events.is_empty() {
                let buttons: Vec<Value> = events.iter().map(|button| json!({ "source": button.source, "event": button.event })).collect();
                let flows: Vec<Value> = choices.iter().map(|choice| json!({ "id": choice.id, "name": choice.name })).collect();
                fields.insert("workflowChoices".into(), json!({ "events": buttons, "workflows": flows }));
            }
        }
        Ok(out)
    }

    /// Takes a review back for saving, once, after everything it was shown is checked again.
    pub fn take(&self, token: &str, options: &Value) -> Result<Reviewed> {
        let args = recipe_draft_args("market.recipeDraftInstall", &[Value::String(token.to_owned()), options.clone()])?;
        let given = &args[1];
        let if_match = given.text("ifMatch").map(str::to_owned);
        let mut preferences = recipe_preferences(given)?;
        let review = {
            let mut reviews = self.reviews.lock();
            reviews.iter().position(|(held, _)| held == token).map(|at| reviews.remove(at).1)
        };
        let Some(review) = review.filter(|review| review.host_id == self.around.host_id() && review.expires_at > (self.now)()) else {
            refuse!("This review expired. Review the recipe again on this computer.")
        };
        let envelope = checked_recipe(&Value::String(review.canonical.clone()), self.catalog_version)?;
        if digest(&canonical_recipe_json(&envelope)) != review.sha256 {
            refuse!("The reviewed recipe changed.");
        }
        let held = review.current.as_ref().map(|current| current.sha256.as_str());
        if held != if_match.as_deref() || self.around.current(envelope.text("id").unwrap_or_default())? != review.current {
            refuse!("Review the current recipe again to replace it.");
        }
        let bots = self.around.bot_ids();
        if preferences.bot_ids.iter().any(|id| !bots.contains(id)) {
            refuse!("Choose bots on this computer.");
        }
        if let Some(workflow) = given.get("workflow") {
            let (source, event, workflow_id) =
                (workflow.text("source").unwrap_or_default(), workflow.text("event").unwrap_or_default(), workflow.text("workflowId").unwrap_or_default());
            let choice = review.choices.iter().find(|choice| choice.id == workflow_id);
            let still = |choice: &ManualWorkflow| {
                let listed = self.around.workflows().unwrap_or_default();
                listed
                    .iter()
                    .find(|flow| flow.text("id") == Some(choice.id.as_str()))
                    .and_then(manual_recipe_workflow)
                    .is_some_and(|now| now.revision == choice.revision)
            };
            let reachable = recipe_buttons(&envelope, envelope.at("sampleData"), None)?.iter().any(|button| button.source == source && button.event == event);
            let Some(choice) = choice.filter(|choice| reachable && still(choice)) else { refuse!("Review the button and workflow again on this computer.") };
            preferences.binding = Some(json!({
                "source": source, "event": event, "workflowId": workflow_id, "revision": choice.revision, "sha256": review.sha256, "grant": hex(&bk_base::random_bytes::<16>()),
            }));
        }
        Ok(Reviewed { envelope, sha256: review.sha256, if_match, preferences })
    }
}
