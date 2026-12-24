//! Surfaces: checking that a card's components form a tree, and applying a sequence of messages to the
//! surfaces a conversation holds. Follows `a2ui.mjs` from `validateSurfaceTree` to `applyA2uiMessages`.

use std::collections::{HashMap, HashSet};

use bk_base::js;
use bk_base::json::number;
use bk_base::time;
use serde_json::Value;

use crate::catalog::{Registry, build_catalog_registry, validate_catalog_definition};
use crate::component::{LegacyIds, child_refs_of_component, component_id_error};
use crate::consts::{A2UI_BASIC_CATALOG_ID, A2UI_LIMITS, A2UI_VERSION};
use crate::data::set_data_at_pointer;
use crate::decisions::id_key;
use crate::message::{MessageOptions, validate_a2ui_messages};
use crate::util::{A2uiError, Map, Prop, Result, bail, byte_size};
use crate::validate::is_identifier;

/// What a check of a card's tree found.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct TreeCheck {
    pub valid: bool,
    pub errors: Vec<String>,
}

impl TreeCheck {
    pub fn to_value(&self) -> Value {
        serde_json::json!({ "valid": self.valid, "errors": self.errors })
    }
}

fn string_list(value: Option<&Value>) -> Option<&Vec<Value>> {
    value.and_then(Value::as_array)
}

/// The definition a component has in a catalog a card brought, if it is in one.
fn def_of<'a>(registry: &'a Registry, comp: &Value, surface_catalog_id: &str) -> Option<&'a Value> {
    let key = match comp.prop("@catalogId") {
        Some(Value::String(id)) if !id.is_empty() => id.as_str(),
        Some(other) if bk_base::json::truthy(other) => return None,
        _ => surface_catalog_id,
    };
    registry.get(key)?.component_def(comp.prop("component").and_then(Value::as_str)?)
}

/// Checks a surface's components: unique ids, a root, every referenced child present, no cycles, and
/// what each catalog says about which components may sit inside which (`allowedParents`,
/// `allowedChildren`).
pub fn validate_surface_tree(surface: &Value, registry: Option<&Registry>, legacy_component_ids: Option<&LegacyIds>) -> Result<TreeCheck> {
    let mut errors: Vec<String> = Vec::new();
    let components: &[Value] = match surface.prop("components") {
        Some(Value::Array(list)) => list,
        _ => &[],
    };
    let surface_catalog_id = match surface.prop("catalogId") {
        Some(Value::String(id)) if !id.is_empty() => id.clone(),
        Some(other) if bk_base::json::truthy(other) => js::string(other),
        _ => A2UI_BASIC_CATALOG_ID.to_owned(),
    };
    let built;
    let reg = match registry {
        Some(registry) => registry,
        None => {
            let inline = match surface.prop("inlineCatalogs") {
                Some(Value::Array(list)) => list.as_slice(),
                _ => &[],
            };
            built = build_catalog_registry(inline)?;
            &built
        }
    };
    let mut by_id: Vec<(String, &Value)> = Vec::new();
    for (index, comp) in components.iter().enumerate() {
        if let Some(error) = component_id_error(comp.prop("id"), &format!("components[{index}].id"), legacy_component_ids) {
            errors.push(error);
        }
        let key = comp.prop("id").map_or_else(|| "u".to_owned(), id_key);
        match by_id.iter_mut().find(|(held, _)| *held == key) {
            Some(entry) => {
                errors.push(format!("Duplicate component id \"{}\".", comp.prop("id").map_or_else(|| "undefined".to_owned(), js::string)));
                entry.1 = comp;
            }
            None => by_id.push((key, comp)),
        }
    }
    let find = |id: &Value| by_id.iter().find(|(held, _)| *held == id_key(id)).map(|(_, comp)| *comp);
    let root_id = Value::String("root".into());
    if find(&root_id).is_none() {
        errors.push("Surface must contain a component with id \"root\" (the top of the tree, usually a Column).".to_owned());
    }

    for comp in components {
        let parent_def = def_of(reg, comp, &surface_catalog_id);
        for reference in child_refs_of_component(comp, Some(reg), &surface_catalog_id) {
            let Some(target) = find(&reference.id) else {
                let missing = js::string(&reference.id);
                errors.push(format!(
                    "Component \"{}\" references missing {} \"{missing}\". Add a component with \"id\": \"{missing}\" or change the reference.",
                    comp.prop("id").map_or_else(|| "undefined".to_owned(), js::string),
                    reference.field
                ));
                continue;
            };
            let target_kind = target.prop("component");
            let parent_kind = comp.prop("component").map_or_else(|| "undefined".to_owned(), js::string);
            let shown_target = target_kind.map_or_else(|| "undefined".to_owned(), js::string);
            if let Some(allowed) = parent_def.and_then(|def| def.prop("allowedChildren")).filter(|allowed| truthy_some(allowed))
                && !string_list(Some(allowed)).is_some_and(|allowed| target_kind.is_some_and(|kind| allowed.contains(kind)))
            {
                errors.push(format!("UNALLOWED_CHILD: Component \"{shown_target}\" is not allowed inside \"{parent_kind}\"."));
            }
            let child_def = def_of(reg, target, &surface_catalog_id);
            if let Some(allowed) = child_def.and_then(|def| def.prop("allowedParents")).filter(|allowed| truthy_some(allowed))
                && !string_list(Some(allowed)).is_some_and(|allowed| comp.prop("component").is_some_and(|kind| allowed.contains(kind)))
            {
                errors.push(format!("UNALLOWED_PARENT: Component \"{shown_target}\" is not allowed as a child of \"{parent_kind}\"."));
            }
        }
    }

    // Root parent is implicit "Surface"
    if let Some(root) = find(&root_id) {
        let allowed = def_of(reg, root, &surface_catalog_id).and_then(|def| def.prop("allowedParents")).filter(|allowed| truthy_some(allowed));
        if let Some(allowed) = allowed
            && !string_list(Some(allowed)).is_some_and(|allowed| allowed.contains(&Value::String("Surface".into())))
        {
            errors.push(format!(
                "UNALLOWED_PARENT: Component \"{}\" is not allowed as a child of \"Surface\".",
                root.prop("component").map_or_else(|| "undefined".to_owned(), js::string)
            ));
        }
        // Cycle check from root
        let mut visiting: Vec<String> = Vec::new();
        let mut visited: HashSet<String> = HashSet::new();
        walk(&root_id, &find, reg, &surface_catalog_id, &mut visiting, &mut visited, &mut errors);
    }
    Ok(TreeCheck { valid: errors.is_empty(), errors })
}

fn truthy_some(value: &Value) -> bool {
    bk_base::json::truthy(value)
}

fn walk<'a>(
    id: &Value,
    find: &dyn Fn(&Value) -> Option<&'a Value>,
    registry: &Registry,
    surface_catalog_id: &str,
    visiting: &mut Vec<String>,
    visited: &mut HashSet<String>,
    errors: &mut Vec<String>,
) {
    let key = id_key(id);
    if visiting.contains(&key) {
        errors.push(format!("Component cycle detected involving \"{}\".", js::string(id)));
        return;
    }
    if visited.contains(&key) {
        return;
    }
    let Some(comp) = find(id) else { return };
    visiting.push(key.clone());
    for reference in child_refs_of_component(comp, Some(registry), surface_catalog_id) {
        walk(&reference.id, find, registry, surface_catalog_id, visiting, visited, errors);
    }
    visiting.retain(|held| *held != key);
    visited.insert(key);
}

/// What the host says about the conversation a batch of messages belongs to.
#[derive(Clone, Debug, Default)]
pub struct ApplyMeta {
    /// Catalogs the messages bring (checked here).
    pub inline_catalogs: Option<Vec<Value>>,
    /// The time to stamp surfaces with; now when none.
    pub now: Option<f64>,
    /// The bot sending the messages; it may only change surfaces it owns.
    pub bot_id: Option<String>,
    pub allow_members: bool,
    pub workflow: Option<Value>,
    pub dispatch: Option<Value>,
}

/// What a batch of messages may use beyond the messages.
#[derive(Clone, Debug, Default)]
pub struct ApplyOptions {
    pub allow_unknown_components: bool,
    pub surface_catalog_id: Option<String>,
    pub extra_catalogs: Vec<Value>,
    pub legacy_component_ids: Option<LegacyIds>,
}

/// What applying a batch of messages gave.
#[derive(Clone, Debug, PartialEq)]
pub struct ApplyResult {
    /// Every surface, in the order they were first held, deleted ones marked `deleted`.
    pub surfaces: Vec<(String, Value)>,
    pub created_ids: Vec<String>,
    pub updated_ids: Vec<String>,
    pub deleted_ids: Vec<String>,
    pub touched_ids: Vec<String>,
    pub renderer_function_calls: Vec<Value>,
    pub agent_function_responses: Vec<Value>,
}

struct Ordered<T>(Vec<(String, T)>);

impl<T> Ordered<T> {
    fn get(&self, key: &str) -> Option<&T> {
        self.0.iter().find(|(held, _)| held == key).map(|(_, value)| value)
    }

    fn get_mut(&mut self, key: &str) -> Option<&mut T> {
        self.0.iter_mut().find(|(held, _)| held == key).map(|(_, value)| value)
    }

    fn set(&mut self, key: String, value: T) {
        match self.get_mut(&key) {
            Some(held) => *held = value,
            None => self.0.push((key, value)),
        }
    }
}

fn add(list: &mut Vec<String>, id: &str) {
    if !list.iter().any(|held| held == id) {
        list.push(id.to_owned());
    }
}

fn remove(list: &mut Vec<String>, id: &str) {
    list.retain(|held| held != id);
}

fn live<'a>(surfaces: &'a mut Ordered<Value>, id: &str, missing: impl FnOnce() -> String) -> Result<&'a mut Map> {
    match surfaces.get_mut(id) {
        Some(Value::Object(surface)) if !surface.get("deleted").is_some_and(bk_base::json::truthy) => Ok(surface),
        _ => Err(A2uiError::new(missing())),
    }
}

fn owned_by_another(surface: &Map, bot_id: Option<&str>) -> bool {
    match (bot_id.filter(|bot| !bot.is_empty()), surface.get("ownerBotId")) {
        (Some(bot), Some(owner)) if bk_base::json::truthy(owner) => owner.as_str() != Some(bot),
        _ => false,
    }
}

/// Applies a validated run of messages to the surfaces a conversation holds (`existing`, by surface id),
/// and gives the new surfaces. Enforces the v1.0 life cycle (no second `createSurface` without
/// `deleteSurface`, updates need a live surface, a bot only changes its own surfaces, the component and
/// size limits), and queues `callRendererFunction` and records `agentFunctionResponse` messages.
///
/// The surfaces given are copied, not changed.
pub fn apply_a2ui_messages(existing: &[Value], raw_messages: &Value, meta: &ApplyMeta, options: &ApplyOptions) -> Result<ApplyResult> {
    let inline_catalogs: Vec<Value> = match &meta.inline_catalogs {
        Some(list) => list.iter().map(validate_catalog_definition).collect::<Result<_>>()?,
        None => Vec::new(),
    };
    let mut all_catalogs: Vec<Value> = options.extra_catalogs.iter().cloned().chain(inline_catalogs.iter().cloned()).collect();
    let mut surfaces: Ordered<Value> = Ordered(Vec::new());
    let mut surface_catalog_by_id: HashMap<String, String> = HashMap::new();
    let mut previous_ids: HashMap<String, LegacyIds> = HashMap::new();
    for surface in existing {
        let id = surface.prop("surfaceId").map(js::string).unwrap_or_else(|| "undefined".to_owned());
        surfaces.set(id.clone(), surface.clone());
        if !surface.prop("deleted").is_some_and(truthy_some) {
            let legacy: LegacyIds = match surface.prop("components") {
                Some(Value::Array(list)) => list
                    .iter()
                    .map(|comp| comp.prop("id").map_or_else(|| "undefined".to_owned(), js::string))
                    .filter(|comp_id| !is_identifier(comp_id))
                    .collect(),
                _ => LegacyIds::new(),
            };
            if !legacy.is_empty() {
                previous_ids.insert(id.clone(), legacy);
            }
        }
        let catalog = match surface.prop("catalogId") {
            Some(found) if truthy_some(found) => js::string(found),
            _ => A2UI_BASIC_CATALOG_ID.to_owned(),
        };
        surface_catalog_by_id.insert(id, catalog);
        if let Some(Value::Array(inline)) = surface.prop("inlineCatalogs") {
            all_catalogs.extend(inline.iter().cloned());
        }
    }
    let registry = build_catalog_registry(&all_catalogs)?;
    let messages = validate_a2ui_messages(
        raw_messages,
        &MessageOptions {
            allow_unknown_components: options.allow_unknown_components,
            surface_catalog_id: options.surface_catalog_id.as_deref(),
            registry: Some(&registry),
            legacy_component_ids: options.legacy_component_ids.as_ref(),
            surface_catalog_by_id: Some(&surface_catalog_by_id),
            previous_component_ids: Some(&previous_ids),
            ..MessageOptions::default()
        },
    )?;
    let mut touched: Vec<String> = Vec::new();
    let mut created: Vec<String> = Vec::new();
    let mut deleted: Vec<String> = Vec::new();
    let mut renderer_function_calls = Vec::new();
    let mut agent_function_responses = Vec::new();
    let now = meta.now.unwrap_or_else(|| time::now_ms() as f64);
    let bot = meta.bot_id.as_deref();

    for message in &messages {
        if let Some(cs) = message.prop("createSurface") {
            let id = cs.prop("surfaceId").and_then(Value::as_str).unwrap_or("").to_owned();
            if let Some(held) = surfaces.get(&id)
                && !held.prop("deleted").is_some_and(truthy_some)
            {
                bail!("INTEGRITY_ERROR: Surface \"{id}\" already exists. Send deleteSurface first or use updateComponents/updateDataModel.");
            }
            let mut surface = Map::new();
            surface.insert("surfaceId".into(), Value::String(id.clone()));
            surface.insert("version".into(), Value::String(A2UI_VERSION.into()));
            surface.insert(
                "catalogId".into(),
                match cs.prop("catalogId") {
                    Some(found) if truthy_some(found) => found.clone(),
                    _ => Value::String(A2UI_BASIC_CATALOG_ID.into()),
                },
            );
            surface.insert("sendDataModel".into(), Value::Bool(cs.prop("sendDataModel") == Some(&Value::Bool(true))));
            surface.insert("components".into(), cs.prop("components").cloned().unwrap_or_else(|| Value::Array(Vec::new())));
            surface.insert("dataModel".into(), cs.prop("dataModel").cloned().unwrap_or_else(|| Value::Object(Map::new())));
            if !inline_catalogs.is_empty() {
                surface.insert("inlineCatalogs".into(), Value::Array(inline_catalogs.clone()));
            }
            if let Some(metadata) = cs.prop("metadata").filter(|metadata| truthy_some(metadata)) {
                surface.insert("metadata".into(), metadata.clone());
            }
            if let Some(bot) = bot.filter(|bot| !bot.is_empty()) {
                surface.insert("ownerBotId".into(), Value::String(bot.to_owned()));
            }
            if meta.allow_members {
                surface.insert("allowMembers".into(), Value::Bool(true));
            }
            if let Some(workflow) = meta.workflow.as_ref().filter(|workflow| truthy_some(workflow)) {
                surface.insert("workflow".into(), workflow.clone());
            }
            if let Some(dispatch) = meta.dispatch.as_ref().filter(|dispatch| truthy_some(dispatch)) {
                surface.insert("dispatch".into(), dispatch.clone());
            }
            surface.insert("createdAt".into(), number(now));
            surface.insert("updatedAt".into(), number(now));
            surfaces.set(id.clone(), Value::Object(surface));
            add(&mut created, &id);
            remove(&mut deleted, &id);
            add(&mut touched, &id);
        } else if let Some(update) = message.prop("updateComponents") {
            let id = update.prop("surfaceId").and_then(Value::as_str).unwrap_or("").to_owned();
            let surface = live(&mut surfaces, &id, || format!("Surface \"{id}\" does not exist. Send createSurface first."))?;
            if owned_by_another(surface, bot) {
                bail!("Surface \"{id}\" belongs to another bot and cannot be updated.");
            }
            let mut by_id: Ordered<Value> = Ordered(Vec::new());
            if let Some(Value::Array(held)) = surface.get("components") {
                for comp in held {
                    by_id.set(comp.prop("id").map_or_else(|| "u".to_owned(), id_key), comp.clone());
                }
            }
            if let Some(Value::Array(incoming)) = update.prop("components") {
                for comp in incoming {
                    by_id.set(comp.prop("id").map_or_else(|| "u".to_owned(), id_key), comp.clone());
                }
            }
            if by_id.0.len() > A2UI_LIMITS.max_components {
                bail!("Surface \"{id}\" exceeds maximum of {} components.", A2UI_LIMITS.max_components);
            }
            surface.insert("components".into(), Value::Array(by_id.0.into_iter().map(|(_, comp)| comp).collect()));
            surface.insert("updatedAt".into(), number(now));
            add(&mut touched, &id);
        } else if let Some(update) = message.prop("updateDataModel") {
            let id = update.prop("surfaceId").and_then(Value::as_str).unwrap_or("").to_owned();
            let surface = live(&mut surfaces, &id, || format!("Surface \"{id}\" does not exist. Send createSurface first."))?;
            if owned_by_another(surface, bot) {
                bail!("Surface \"{id}\" belongs to another bot and cannot be updated.");
            }
            let path = update.prop("path").and_then(Value::as_str).filter(|path| !path.is_empty()).unwrap_or("/");
            let model = set_data_at_pointer(surface.get("dataModel").unwrap_or(&Value::Null), path, update.prop("value").unwrap_or(&Value::Null))?;
            surface.insert("dataModel".into(), model);
            surface.insert("updatedAt".into(), number(now));
            add(&mut touched, &id);
        } else if let Some(delete) = message.prop("deleteSurface") {
            let id = delete.prop("surfaceId").and_then(Value::as_str).unwrap_or("").to_owned();
            let surface = live(&mut surfaces, &id, || format!("Surface \"{id}\" does not exist."))?;
            if owned_by_another(surface, bot) {
                bail!("Surface \"{id}\" belongs to another bot and cannot be deleted.");
            }
            surface.insert("deleted".into(), Value::Bool(true));
            surface.insert("updatedAt".into(), number(now));
            add(&mut deleted, &id);
            add(&mut touched, &id);
        } else if let Some(call) = message.prop("callRendererFunction") {
            renderer_function_calls.push(call.clone());
            let target = call.prop("surfaceId").and_then(Value::as_str).filter(|id| !id.is_empty()).filter(|id| surfaces.get(id).is_some());
            if let Some(id) = target {
                let Some(Value::Object(surface)) = surfaces.get_mut(id) else { continue };
                if owned_by_another(surface, bot) {
                    bail!("Surface \"{id}\" belongs to another bot.");
                }
                let mut pending: Vec<Value> = match surface.get("pendingRendererCalls") {
                    Some(Value::Array(held)) => held.clone(),
                    _ => Vec::new(),
                };
                if !pending.iter().any(|held| held.prop("functionCallId") == call.prop("functionCallId")) {
                    let mut stamped = call.as_object().cloned().unwrap_or_default();
                    stamped.insert("createdAt".into(), number(now));
                    pending.push(Value::Object(stamped));
                }
                let keep = pending.len().saturating_sub(A2UI_LIMITS.max_function_calls_per_surface);
                surface.insert("pendingRendererCalls".into(), Value::Array(pending.split_off(keep)));
                surface.insert("updatedAt".into(), number(now));
                add(&mut touched, id);
            }
        } else if let Some(response) = message.prop("agentFunctionResponse") {
            agent_function_responses.push(response.clone());
        }
    }

    // Validate tree integrity for every non-deleted touched surface that was created or had component
    // updates, reporting the problems of all of them together.
    let mut tree_problems: Vec<A2uiError> = Vec::new();
    for id in &touched {
        let Some(surface) = surfaces.get(id).filter(|surface| !surface.prop("deleted").is_some_and(truthy_some)) else { continue };
        if !matches!(surface.prop("components"), Some(Value::Array(list)) if !list.is_empty()) {
            tree_problems.push(A2uiError::new(format!("Surface \"{id}\" has no components. Include components with a \"root\" component.")));
            continue;
        }
        let legacy = if created.contains(id) { options.legacy_component_ids.as_ref() } else { previous_ids.get(id) };
        let check = validate_surface_tree(surface, Some(&registry), legacy)?;
        if !check.valid {
            tree_problems.extend(check.errors.iter().map(|error| A2uiError::new(format!("Surface \"{id}\" tree error: {error}"))));
        }
        if byte_size(surface) > A2UI_LIMITS.max_payload_bytes {
            tree_problems.push(A2uiError::new(format!("Surface \"{id}\" exceeds maximum stored size of {} bytes.", A2UI_LIMITS.max_payload_bytes)));
        }
    }
    if !tree_problems.is_empty() {
        return Err(A2uiError::from_problems(tree_problems));
    }

    let updated_ids = touched.iter().filter(|id| !created.contains(id) && !deleted.contains(id)).cloned().collect();
    Ok(ApplyResult {
        surfaces: surfaces.0,
        created_ids: created,
        updated_ids,
        deleted_ids: deleted,
        touched_ids: touched,
        renderer_function_calls,
        agent_function_responses,
    })
}

/// The space a person may open that a reference (an id, or a name) names. An exact id wins; then a name
/// without regard to case, preferring a space that isn't built in (or is the person's own).
pub fn resolve_accessible_space<'a>(spaces: &'a [Value], reference: &Value) -> Option<&'a Value> {
    let wanted = js::trim(reference.as_str()?);
    if wanted.is_empty() || spaces.is_empty() {
        return None;
    }
    let open: Vec<&Value> = spaces
        .iter()
        .filter(|space| {
            space.is_object()
                && space.prop("id").and_then(Value::as_str).is_some_and(|id| !js::trim(id).is_empty())
                && !space.prop("can").is_some_and(Value::is_null)
        })
        .collect();
    if let Some(found) = open.iter().find(|space| space.prop("id").and_then(Value::as_str) == Some(wanted)) {
        return Some(found);
    }
    let lower = wanted.to_lowercase();
    let named = |space: &&&Value| space.prop("name").and_then(Value::as_str).is_some_and(|name| name.to_lowercase() == lower);
    open.iter()
        .filter(named)
        .find(|space| !space.prop("builtin").is_some_and(truthy_some) || space.prop("mine").is_some_and(truthy_some))
        .or_else(|| open.iter().find(named))
        .copied()
}
