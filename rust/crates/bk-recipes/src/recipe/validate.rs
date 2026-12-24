//! A recipe's envelope: who made it, what it is called, its data, its components and its Studio
//! states, and its expansion into the messages that draw it (`link/a2ui-recipe.mjs`, from
//! `validateRecipe` to `expandRecipeToA2uiMessages`).

use std::{
    collections::{HashMap, HashSet, VecDeque},
    sync::LazyLock,
};

use bk_a2ui::{
    component::{ComponentOptions, LegacyIds, validate_a2ui_component},
    consts::{A2UI_BOTKINS_CATALOG_ID, A2UI_BOTKINS_CATALOG_VERSION, A2UI_VERSION},
    message::{MessageOptions, validate_a2ui_messages},
    surface::validate_surface_tree,
};
use bk_base::{Json, Result, Value, js, refuse};
use regex::Regex;
use serde_json::json;

use super::{
    A2UI_RECIPE_FORMAT, A2UI_RECIPE_PROTOCOL_VERSION, A2UI_RECIPE_SCHEMA_VERSION, LIMITS, Problem,
    components::{child_refs, validate_component_safety},
    data::{
        check_json_object, dangerous, is_integer, validate_recipe_data, validate_recipe_data_schema, validate_recipe_live_data, validate_recipe_post_resolution,
    },
    format_recipe_errors, parse_recipe_id, parse_recipe_json_strict,
    studio::{resolve_validated_studio, validate_studio},
};
use crate::util::{clone_json, entries, forbidden, join, js_regex, json_bytes};

const TOP_KEYS: [&str; 14] = [
    "format",
    "schemaVersion",
    "protocolVersion",
    "id",
    "version",
    "author",
    "title",
    "description",
    "tags",
    "minCatalogVersion",
    "dataSchema",
    "sampleData",
    "components",
    "studio",
];
static SEMVER: LazyLock<Regex> = LazyLock::new(|| {
    js_regex(r"^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$", false)
});
static TAG: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^[a-z0-9][a-z0-9-]{0,31}$", false));

/// What a check may be told beyond the recipe.
#[derive(Clone, Debug, Default)]
pub struct ValidateOptions {
    /// Publishers whose recipes are accepted here; any when none.
    pub allowed_publishers: Option<Vec<String>>,
    /// The recipe was read from this computer's own store: component ids made before the id rules
    /// stay. Never taken from a recipe.
    pub stored: bool,
}

/// What a recipe check found: every fault, and the recipe as it is kept when there are none.
#[derive(Clone, Debug, Default)]
pub struct Validated {
    pub errors: Vec<Problem>,
    pub recipe: Option<Value>,
}

impl Validated {
    pub fn valid(&self) -> bool {
        self.errors.is_empty() && self.recipe.is_some()
    }

    /// `{ valid, errors, recipe }`.
    pub fn to_value(&self) -> Value {
        json!({ "valid": self.errors.is_empty(), "errors": self.errors.iter().map(Problem::to_value).collect::<Vec<_>>(), "recipe": self.recipe })
    }

    fn refused(errors: Vec<Problem>) -> Self {
        Self { errors, recipe: None }
    }
}

fn push(errors: &mut Vec<Problem>, path: impl Into<String>, message: impl Into<String>) {
    errors.push(Problem::new(path, message));
}

/// A text that is non-empty after trimming and within `most` UTF-16 units.
fn plain_text(value: Option<&Value>, most: usize) -> Option<&str> {
    value.and_then(Value::as_str).filter(|text| !js::trim(text).is_empty() && js::len(text) <= most)
}

/// Checks a canonical `.recipe.json` (its text, or the object parsed from it).
pub fn validate_recipe(input: &Value, options: &ValidateOptions) -> Validated {
    let mut errors: Vec<Problem> = Vec::new();
    let parsed;
    let raw = match input {
        Value::String(text) => match parse_recipe_json_strict(text) {
            Ok(value) => {
                parsed = value;
                &parsed
            }
            Err(problems) => return Validated::refused(problems),
        },
        other => {
            if let Some(found) = check_json_object(other, "") {
                return Validated::refused(vec![found]);
            }
            other
        }
    };
    let Some(fields) = raw.as_object() else { return Validated::refused(vec![Problem::new("", "Recipe envelope must be a JSON object.")]) };
    let bytes = json_bytes(raw);
    if bytes > LIMITS.max_recipe_bytes {
        return Validated::refused(vec![Problem::new("", format!("Recipe exceeds {} bytes ({bytes} bytes).", LIMITS.max_recipe_bytes))]);
    }
    for (key, _) in entries(fields) {
        if forbidden(key) {
            push(&mut errors, join("", key), format!("Forbidden property \"{key}\"."));
        } else if !TOP_KEYS.contains(&key.as_str()) {
            push(&mut errors, join("", key), format!("Unknown top-level recipe property \"{key}\"."));
        }
    }

    if raw.text("format") != Some(A2UI_RECIPE_FORMAT) {
        push(&mut errors, "/format", format!("format must be \"{A2UI_RECIPE_FORMAT}\"."));
    }
    if raw.get("schemaVersion").and_then(Value::as_f64) != Some(A2UI_RECIPE_SCHEMA_VERSION as f64) {
        push(&mut errors, "/schemaVersion", format!("schemaVersion must be {A2UI_RECIPE_SCHEMA_VERSION}."));
    }
    if raw.text("protocolVersion") != Some(A2UI_RECIPE_PROTOCOL_VERSION) {
        push(&mut errors, "/protocolVersion", format!("protocolVersion must be \"{A2UI_RECIPE_PROTOCOL_VERSION}\"."));
    }

    match parse_recipe_id(raw.get("id").unwrap_or(&Value::Null)) {
        None => push(&mut errors, "/id", "id must be \"publisher/slug\" using lowercase ASCII letters, digits, and hyphens."),
        Some(id) => {
            if let Some(allowed) = options.allowed_publishers.as_ref().filter(|allowed| !allowed.contains(&id.publisher)) {
                push(&mut errors, "/id", format!("Publisher \"{}\" is not allowed here (expected one of: {}).", id.publisher, allowed.join(", ")));
            }
        }
    }
    if !raw.text("version").is_some_and(|version| SEMVER.is_match(version)) {
        push(&mut errors, "/version", "version must be a valid SemVer string (e.g. 1.0.0).");
    }

    match raw.get("author").and_then(Value::as_object) {
        None => push(&mut errors, "/author", "author must be an object with id and name."),
        Some(author) => {
            for (key, _) in entries(author) {
                if key != "id" && key != "name" {
                    push(&mut errors, join("/author", key), format!("Unknown author property \"{key}\"."));
                }
            }
            if plain_text(author.get("id"), LIMITS.max_author_id_length).is_none() {
                push(&mut errors, "/author/id", format!("author.id must be a non-empty string (max {} chars).", LIMITS.max_author_id_length));
            }
            if plain_text(author.get("name"), LIMITS.max_author_name_length).is_none() {
                push(&mut errors, "/author/name", format!("author.name must be a non-empty string (max {} chars).", LIMITS.max_author_name_length));
            }
        }
    }

    match plain_text(raw.get("title"), LIMITS.max_title_length) {
        None => push(&mut errors, "/title", format!("title must be a non-empty string (max {} chars).", LIMITS.max_title_length)),
        Some(title) if dangerous(title) => push(&mut errors, "/title", "title cannot contain HTML or script markup."),
        Some(_) => {}
    }
    match plain_text(raw.get("description"), LIMITS.max_description_length) {
        None => push(&mut errors, "/description", format!("description must be a non-empty string (max {} chars).", LIMITS.max_description_length)),
        Some(text) if dangerous(text) => push(&mut errors, "/description", "description cannot contain HTML or script markup."),
        Some(_) => {}
    }

    match raw.get("tags").and_then(Value::as_array) {
        None => push(&mut errors, "/tags", "tags must be an array of strings."),
        Some(tags) => {
            if tags.len() > LIMITS.max_tags {
                push(&mut errors, "/tags", format!("tags allows at most {} items.", LIMITS.max_tags));
            }
            let mut seen: HashSet<&str> = HashSet::new();
            for (index, tag) in tags.iter().enumerate() {
                let at = join("/tags", index);
                match tag.as_str().filter(|tag| TAG.is_match(tag)) {
                    None => push(&mut errors, at, "Each tag must be lowercase alphanumeric/hyphen (1-32 chars)."),
                    Some(tag) if !seen.insert(tag) => push(&mut errors, at, format!("Duplicate tag \"{tag}\".")),
                    Some(_) => {}
                }
            }
        }
    }

    if !raw.get("minCatalogVersion").is_some_and(|min| is_integer(min) && min.as_f64().is_some_and(|min| (1.0..=100.0).contains(&min))) {
        push(&mut errors, "/minCatalogVersion", "minCatalogVersion must be an integer between 1 and 100.");
    }

    let schema_check = validate_recipe_data_schema(raw.get("dataSchema"), "/dataSchema");
    let schema_valid = schema_check.valid();
    errors.extend(schema_check.errors);
    let sample = raw.get("sampleData");
    if schema_valid {
        let check = validate_recipe_data(raw.get("dataSchema").unwrap_or(&Value::Null), sample, "/sampleData");
        errors.extend(check.errors);
    } else if !sample.is_some_and(Value::is_object) {
        push(&mut errors, "/sampleData", "sampleData must be a JSON object.");
    }

    // Installed bytes pin Studio patches, receipts and workflow grants to the original keys.
    let components = raw.get("components").and_then(Value::as_array);
    let legacy: Option<LegacyIds> =
        components.filter(|_| options.stored).map(|list| list.iter().filter_map(|comp| comp.text("id").map(str::to_owned)).collect());
    let mut checked: Vec<Value> = Vec::new();
    match components.filter(|list| !list.is_empty()) {
        None => push(&mut errors, "/components", "components must be a non-empty array."),
        Some(list) => {
            if list.len() > LIMITS.max_components {
                push(&mut errors, "/components", format!("components exceeds limit of {} ({}).", LIMITS.max_components, list.len()));
            }
            let mut seen: HashSet<&str> = HashSet::new();
            for (index, comp) in list.iter().enumerate() {
                let at = join("/components", index);
                if !comp.is_object() {
                    push(&mut errors, at, "Component must be an object.");
                    continue;
                }
                if let Some(id) = comp.text("id")
                    && !seen.insert(id)
                {
                    push(&mut errors, join(&at, "id"), format!("Duplicate component id \"{id}\"."));
                }
                validate_component_safety(comp, &at, &mut errors);
                let component_options = ComponentOptions {
                    allow_unknown_components: false,
                    legacy_component_ids: legacy.as_ref(),
                    surface_catalog_id: Some(A2UI_BOTKINS_CATALOG_ID),
                    ..Default::default()
                };
                match validate_a2ui_component(comp, index, &component_options) {
                    Ok(clean) => checked.push(clean),
                    Err(error) => push(&mut errors, at, error.message()),
                }
            }
            if checked.len() == list.len() {
                check_tree(&checked, sample, legacy.as_ref(), &mut errors);
            }
        }
    }

    if errors.is_empty()
        && let Some(studio) = raw.get("studio")
    {
        validate_studio(studio, &checked, &mut errors, legacy.as_ref());
    }
    if !errors.is_empty() {
        return Validated::refused(errors);
    }

    let author = raw.get("author").unwrap_or(&Value::Null);
    let mut clean = json!({
        "format": raw.get("format"),
        "schemaVersion": raw.get("schemaVersion"),
        "protocolVersion": raw.get("protocolVersion"),
        "id": raw.get("id"),
        "version": raw.get("version"),
        "author": { "id": js::trim(author.text("id").unwrap_or_default()), "name": js::trim(author.text("name").unwrap_or_default()) },
        "title": js::trim(raw.text("title").unwrap_or_default()),
        "description": js::trim(raw.text("description").unwrap_or_default()),
        "tags": raw.get("tags"),
        "minCatalogVersion": raw.get("minCatalogVersion"),
        "dataSchema": raw.get("dataSchema"),
        "sampleData": sample,
        "components": checked,
    });
    if let (Some(studio), Some(fields)) = (raw.get("studio"), clean.as_object_mut()) {
        fields.insert("studio".into(), studio.clone());
    }
    Validated { errors: Vec::new(), recipe: Some(clone_json(&clean)) }
}

/// The checks that look at the components together: the tree, reachability from `root`, and what
/// the card turns into once its data is in.
fn check_tree(checked: &[Value], sample: Option<&Value>, legacy: Option<&LegacyIds>, errors: &mut Vec<Problem>) {
    let surface = json!({ "catalogId": A2UI_BOTKINS_CATALOG_ID, "components": checked });
    match validate_surface_tree(&surface, None, legacy) {
        Ok(tree) if tree.valid => {}
        Ok(tree) => {
            errors.extend(tree.errors.iter().map(|message| Problem::new("/components", message.as_str())));
            return;
        }
        Err(error) => {
            errors.push(Problem::new("/components", error.message()));
            return;
        }
    }
    let by_id: HashMap<&str, &Value> = checked.iter().filter_map(|comp| Some((comp.text("id")?, comp))).collect();
    let mut reachable: HashSet<String> = HashSet::new();
    let mut queue: VecDeque<String> = VecDeque::from(["root".to_owned()]);
    while let Some(id) = queue.pop_front() {
        if !reachable.insert(id.clone()) {
            continue;
        }
        let Some(comp) = by_id.get(id.as_str()) else { continue };
        for reference in child_refs(comp) {
            if !reachable.contains(&reference) && by_id.contains_key(reference.as_str()) {
                queue.push_back(reference);
            }
        }
    }
    for (index, comp) in checked.iter().enumerate() {
        let id = comp.text("id").unwrap_or_default();
        if !reachable.contains(id) {
            errors.push(Problem::new(join("/components", index), format!("Orphan component \"{id}\" is not reachable from \"root\".")));
        }
    }
    if let Some(data) = sample.filter(|data| data.is_object()) {
        errors.extend(validate_recipe_post_resolution(checked, data, "/sampleData").errors);
    }
}

/// What the expansion of a recipe may be told.
#[derive(Clone, Debug, Default)]
pub struct ExpandOptions {
    /// The card's id; required.
    pub surface_id: String,
    /// The newest catalog the renderer knows; this host's when none.
    pub catalog_version: Option<i64>,
    pub send_data_model: bool,
    /// A Studio state to show instead of the base card.
    pub state_id: Option<Value>,
    pub stored: bool,
}

/// A recipe turned into the messages that draw it.
#[derive(Clone, Debug)]
pub struct Expanded {
    pub surface_id: String,
    pub recipe_id: String,
    pub version: String,
    pub messages: Vec<Value>,
}

/// Turns a recipe and live data into `createSurface`, `updateComponents` and `updateDataModel`.
/// Never fills in missing data from `sampleData`.
pub fn expand_recipe_to_a2ui_messages(recipe: &Value, data_model: &Value, options: &ExpandOptions) -> Result<Expanded> {
    let surface_id = js::trim(&options.surface_id);
    if surface_id.is_empty() || js::len(surface_id) > 128 {
        refuse!("expandRecipeToA2uiMessages requires a non-empty surfaceId (max 128 chars).");
    }
    let supported = options.catalog_version.unwrap_or(A2UI_BOTKINS_CATALOG_VERSION as i64);
    let validated = validate_recipe(recipe, &ValidateOptions { allowed_publishers: None, stored: options.stored });
    let Some(clean) = validated.recipe.as_ref().filter(|_| validated.valid()) else { refuse!("Invalid recipe: {}", format_recipe_errors(&validated.errors)) };
    let id = clean.text("id").unwrap_or_default();
    let needs = clean.get("minCatalogVersion").and_then(Value::as_i64).unwrap_or(0);
    if needs > supported {
        refuse!("Recipe \"{id}\" requires catalogVersion >= {needs}, but renderer supports {supported}.");
    }
    let live = validate_recipe_live_data(clean, data_model);
    if !live.valid() {
        refuse!("Recipe \"{id}\" dataModel validation failed: {}", format_recipe_errors(&live.errors));
    }
    let mut create = json!({ "surfaceId": surface_id, "catalogId": A2UI_BOTKINS_CATALOG_ID });
    if options.send_data_model
        && let Some(fields) = create.as_object_mut()
    {
        fields.insert("sendDataModel".into(), Value::Bool(true));
    }
    let messages = json!([
        { "version": A2UI_VERSION, "createSurface": create },
        { "version": A2UI_VERSION, "updateComponents": { "surfaceId": surface_id, "components": resolve_validated_studio(clean, data_model, options.state_id.as_ref())? } },
        { "version": A2UI_VERSION, "updateDataModel": { "surfaceId": surface_id, "value": clone_json(data_model) } },
    ]);
    let bytes = json_bytes(&messages);
    if bytes > LIMITS.max_expanded_surface_bytes {
        refuse!("Expanded recipe surface exceeds {} bytes ({bytes} bytes).", LIMITS.max_expanded_surface_bytes);
    }
    let legacy: Option<LegacyIds> = options.stored.then(|| clean.list("components").iter().filter_map(|comp| comp.text("id").map(str::to_owned)).collect());
    let message_options = MessageOptions { legacy_component_ids: legacy.as_ref(), ..Default::default() };
    let messages = match validate_a2ui_messages(&messages, &message_options) {
        Ok(messages) => messages,
        Err(error) => refuse!("{}", error.message()),
    };
    Ok(Expanded { surface_id: surface_id.to_owned(), recipe_id: id.to_owned(), version: clean.text("version").unwrap_or_default().to_owned(), messages })
}
