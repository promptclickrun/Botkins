//! Catalogs: checking one a card brings with it, the registry of every catalog a surface may use, and
//! looking up the functions they declare. Follows `a2ui.mjs` from `validateCatalogDefinition` to
//! `validateFunctionReturnValue`.

use std::sync::LazyLock;

use bk_base::js;
use regex::Regex;
use serde_json::{Value, json};

use crate::consts::{
    A2UI_BASIC_CATALOG_ID, A2UI_BASIC_COMPONENTS, A2UI_BASIC_FUNCTION_DEFS, A2UI_BOTKINS_CATALOG_ID, A2UI_BOTKINS_COMPONENTS, A2UI_BOTKINS_FUNCTION_DEFS,
    A2UI_LIMITS, ALLOWED_CALLERS, OBJECT_PROTOTYPE_NAMES, RETURN_TYPES,
};
use crate::data::sanitize_json_value;
use crate::url_schema::validate_url_annotations;
use crate::util::{Map, Prop, Result, bail, byte_size, entries, reorder, show, truthy};
use crate::validate::validate_extensions;

/// A catalog this host knows by heart.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Builtin {
    Basic,
    Botkins,
}

/// One catalog of components and functions.
#[derive(Clone, Debug, PartialEq)]
pub struct Catalog {
    catalog_id: String,
    builtin: Option<Builtin>,
    /// What [`validate_catalog_definition`] made of it; null for a built-in catalog.
    definition: Value,
}

impl Catalog {
    pub fn catalog_id(&self) -> &str {
        &self.catalog_id
    }

    /// Which built-in catalog this is, or none for one a card brought.
    pub fn builtin(&self) -> Option<Builtin> {
        self.builtin
    }

    /// The checked definition of a catalog a card brought; null for a built-in one.
    pub fn definition(&self) -> &Value {
        &self.definition
    }

    /// The definition of a component a catalog the card brought declares (its own entry, never an
    /// inherited name).
    pub fn component_def(&self, name: &str) -> Option<&Value> {
        if self.builtin.is_some() {
            return None;
        }
        self.definition.prop("components")?.prop(name)
    }

    /// Whether the catalog declares a component of that name.
    pub fn has_component(&self, name: &str) -> bool {
        match self.builtin {
            Some(Builtin::Basic) => A2UI_BASIC_COMPONENTS.contains(&name),
            Some(Builtin::Botkins) => A2UI_BOTKINS_COMPONENTS.contains(&name),
            None => self.component_def(name).is_some(),
        }
    }

    /// What the catalog says about a function. A name every JavaScript object inherits (`toString`)
    /// finds an empty definition there, which `validateFunctionReturnValue` reads as "any".
    pub fn function_def(&self, name: &str) -> Option<Value> {
        let own = match self.builtin {
            Some(Builtin::Basic) => A2UI_BASIC_FUNCTION_DEFS.iter().find(|def| def.name == name).map(|def| def.to_value()),
            Some(Builtin::Botkins) => A2UI_BOTKINS_FUNCTION_DEFS.iter().find(|def| def.name == name).map(|def| def.to_value()),
            None => self.definition.prop("functions").and_then(|functions| functions.prop(name)).cloned(),
        };
        own.or_else(|| OBJECT_PROTOTYPE_NAMES.contains(&name).then(|| json!({})))
    }
}

/// Every catalog a surface may use, in the order they were added.
#[derive(Clone, Debug, PartialEq)]
pub struct Registry {
    catalogs: Vec<Catalog>,
}

impl Registry {
    pub fn get(&self, catalog_id: &str) -> Option<&Catalog> {
        self.catalogs.iter().find(|catalog| catalog.catalog_id == catalog_id)
    }

    pub fn iter(&self) -> impl Iterator<Item = &Catalog> {
        self.catalogs.iter()
    }

    /// A catalog of the same id is replaced where it stands, as a `Map` does.
    fn insert(&mut self, catalog: Catalog) {
        match self.catalogs.iter().position(|held| held.catalog_id == catalog.catalog_id) {
            Some(at) => self.catalogs[at] = catalog,
            None => self.catalogs.push(catalog),
        }
    }
}

static SEMVER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)(?:\.(0|[1-9][0-9]*))?").expect("fixed pattern"));

const CATALOG_TOP_KEYS: &[&str] = &[
    "$schema",
    "$id",
    "protocolVersion",
    "catalogVersion",
    "$defs",
    "title",
    "description",
    "catalogId",
    "metadata",
    "instructions",
    "components",
    "functions",
];

/// Whether a property says "a component id" or "a list of them".
fn child_ref_schema(schema: &Value) -> Option<&'static str> {
    let reference = schema.prop("$ref")?.as_str()?;
    if reference.ends_with("/$defs/Child") || reference.ends_with("/$defs/ComponentId") {
        Some("single")
    } else if reference.ends_with("/$defs/ChildList") {
        Some("list")
    } else {
        None
    }
}

fn string_list(value: &Value) -> bool {
    value.as_array().is_some_and(|items| items.iter().all(Value::is_string))
}

/// Checks a catalog a card brings, as `catalog_definition.json` asks: which child slots a component
/// has, that none is called `Surface`, and what each function declares. Gives the catalog as it is
/// kept: the id trimmed, defaults filled, each component with its `childSlots`.
pub fn validate_catalog_definition(raw: &Value) -> Result<Value> {
    if !raw.is_object() {
        bail!("Catalog definition must be a JSON object.");
    }
    if byte_size(raw) > A2UI_LIMITS.max_inline_catalog_bytes {
        bail!("Catalog definition exceeds {} bytes.", A2UI_LIMITS.max_inline_catalog_bytes);
    }
    let cat = sanitize_json_value(raw)?;
    validate_url_annotations(&cat)?;
    let Value::Object(fields) = &cat else { bail!("Catalog definition must be a JSON object.") };
    for key in crate::util::keys(fields) {
        if !CATALOG_TOP_KEYS.contains(&key.as_str()) {
            bail!("Catalog definition has unknown top-level property \"{key}\".");
        }
    }
    let Some(catalog_id) = fields.get("catalogId").and_then(Value::as_str).filter(|id| !js::trim(id).is_empty()) else {
        bail!("Catalog definition requires a non-empty string \"catalogId\".");
    };
    if fields.get("$schema").is_some_and(|schema| !schema.is_string()) {
        bail!("Catalog $schema must be a string.");
    }
    if fields.get("$id").is_some_and(|id| !id.is_string()) {
        bail!("Catalog $id must be a string.");
    }
    if let Some(version) = fields.get("protocolVersion")
        && !SEMVER.is_match(&js::string(version))
    {
        bail!("Catalog protocolVersion \"{}\" is not valid semver.", js::string(version));
    }
    if let Some(version) = fields.get("catalogVersion")
        && !crate::util::integer(Some(version)).is_some_and(|version| version >= 1.0)
    {
        bail!("Catalog catalogVersion \"{}\" must be a positive integer.", js::string(version));
    }
    if let Some(metadata) = fields.get("metadata") {
        let Value::Object(metadata) = metadata else { bail!("Catalog metadata must be an object.") };
        for key in crate::util::keys(metadata) {
            if key != "extensions" {
                bail!("Catalog metadata has unknown property \"{key}\".");
            }
        }
        validate_extensions(metadata.get("extensions"), "catalog.metadata")?;
    }

    let mut component_schemas = Map::new();
    if let Some(components) = fields.get("components") {
        let Value::Object(components) = components else { bail!("Catalog components must be an object.") };
        for (name, def) in entries(components) {
            if name == "Surface" {
                bail!("Catalog must not define reserved component \"Surface\".");
            }
            let Value::Object(def_fields) = def else { bail!("Catalog component \"{name}\" definition must be an object.") };
            if def_fields.contains_key("anyOf") || def_fields.contains_key("oneOf") {
                bail!("Catalog component \"{name}\" cannot use top-level anyOf/oneOf.");
            }
            if def_fields.get("allowedParents").is_some_and(|parents| !string_list(parents)) {
                bail!("Catalog component \"{name}\" allowedParents must be a string array.");
            }
            if def_fields.get("allowedChildren").is_some_and(|children| !string_list(children)) {
                bail!("Catalog component \"{name}\" allowedChildren must be a string array.");
            }
            let mut child_slots = Map::new();
            if let Some(Value::Object(properties)) = def_fields.get("properties") {
                for (property, schema) in entries(properties) {
                    if let Some(kind) = child_ref_schema(schema) {
                        child_slots.insert(property.clone(), Value::String(kind.to_owned()));
                    }
                }
            }
            let mut kept = def_fields.clone();
            kept.insert("childSlots".into(), Value::Object(reorder(child_slots)));
            component_schemas.insert(name.clone(), Value::Object(kept));
        }
    }

    let mut function_schemas = Map::new();
    if let Some(functions) = fields.get("functions") {
        let Value::Object(functions) = functions else { bail!("Catalog functions must be an object.") };
        for (name, def) in entries(functions) {
            let Value::Object(def_fields) = def else { bail!("Catalog function \"{name}\" definition must be an object.") };
            let call = def_fields.get("properties").and_then(|properties| properties.prop("@call"));
            let declares_call = def_fields.get("type").and_then(Value::as_str) == Some("object")
                && call.is_some_and(|call| call.is_object() && call.prop("const").is_some_and(Value::is_string));
            if !declares_call {
                bail!("Catalog function \"{name}\" must define type:\"object\" and properties[\"@call\"].const.");
            }
            if !def_fields.get("required").and_then(Value::as_array).is_some_and(|required| required.iter().any(|item| item.as_str() == Some("@call"))) {
                bail!("Catalog function \"{name}\" must include \"@call\" in required.");
            }
            let return_type = def_fields.get("returnType");
            if !return_type.and_then(Value::as_str).is_some_and(|kind| RETURN_TYPES.contains(&kind)) {
                bail!("Catalog function \"{name}\" has invalid returnType \"{}\".", show(return_type));
            }
            let allowed =
                def_fields.get("allowedCallers").filter(|callers| !callers.is_null()).cloned().unwrap_or_else(|| Value::String("rendererOnly".into()));
            if !allowed.as_str().is_some_and(|callers| ALLOWED_CALLERS.contains(&callers)) {
                bail!("Catalog function \"{name}\" has invalid allowedCallers \"{}\".", js::string(&allowed));
            }
            let requires_activation = def_fields.get("requiresUserActivation") == Some(&Value::Bool(true));
            if requires_activation && allowed.as_str() != Some("rendererOnly") {
                bail!("Catalog function \"{name}\" sets requiresUserActivation:true so allowedCallers must be \"rendererOnly\".");
            }
            let mut kept = def_fields.clone();
            kept.insert("returnType".into(), return_type.cloned().unwrap_or(Value::Null));
            kept.insert("allowedCallers".into(), allowed);
            kept.insert("requiresUserActivation".into(), Value::Bool(requires_activation));
            function_schemas.insert(name.clone(), Value::Object(kept));
        }
    }

    let mut out = Map::new();
    out.insert("catalogId".into(), Value::String(js::trim(catalog_id).to_owned()));
    for key in ["$schema", "$id", "$defs"] {
        if let Some(value) = fields.get(key).filter(|value| truthy(Some(value))) {
            out.insert(key.into(), value.clone());
        }
    }
    let protocol = fields.get("protocolVersion").filter(|version| truthy(Some(version))).cloned().unwrap_or_else(|| Value::String("1.0".into()));
    out.insert("protocolVersion".into(), protocol);
    for key in ["title", "description"] {
        if let Some(value) = fields.get(key).filter(|value| truthy(Some(value))) {
            out.insert(key.into(), value.clone());
        }
    }
    out.insert("components".into(), Value::Object(reorder(component_schemas)));
    out.insert("functions".into(), Value::Object(reorder(function_schemas)));
    Ok(Value::Object(out))
}

fn custom(definition: Value) -> Catalog {
    let catalog_id = definition.prop("catalogId").and_then(Value::as_str).unwrap_or("").to_owned();
    Catalog { catalog_id, builtin: None, definition }
}

impl Catalog {
    /// A catalog a card brought, from its checked definition (what [`validate_catalog_definition`] gave).
    pub fn from_definition(definition: Value) -> Self {
        custom(definition)
    }
}

/// The built-in Basic and Botkins catalogs, plus any registered or inline ones (checked here; at
/// most `maxInlineCatalogs` of them are read).
pub fn build_catalog_registry(extra_catalogs: &[Value]) -> Result<Registry> {
    let mut registry = Registry { catalogs: Vec::new() };
    registry.insert(Catalog { catalog_id: A2UI_BASIC_CATALOG_ID.into(), builtin: Some(Builtin::Basic), definition: Value::Null });
    registry.insert(Catalog { catalog_id: A2UI_BOTKINS_CATALOG_ID.into(), builtin: Some(Builtin::Botkins), definition: Value::Null });
    for raw in extra_catalogs.iter().take(A2UI_LIMITS.max_inline_catalogs) {
        registry.insert(custom(validate_catalog_definition(raw)?));
    }
    Ok(registry)
}

/// Where to look for a function: the surface's catalog, and any catalogs it brought.
#[derive(Clone, Copy, Debug, Default)]
pub struct LookupOptions<'a> {
    pub surface_catalog_id: Option<&'a str>,
    pub inline_catalogs: &'a [Value],
    pub extra_catalogs: &'a [Value],
}

/// A function a catalog declares.
#[derive(Clone, Debug, PartialEq)]
pub struct FoundFunction {
    pub catalog_id: String,
    pub name: String,
    pub def: Value,
}

impl FoundFunction {
    pub fn to_value(&self) -> Value {
        json!({ "catalogId": self.catalog_id, "name": self.name, "def": self.def })
    }
}

/// The declared function across the catalogs a surface uses, or the catalog `catalog_id` names.
pub fn lookup_catalog_function(name: &str, catalog_id: Option<&str>, options: LookupOptions<'_>) -> Result<Option<FoundFunction>> {
    let all: Vec<Value> = options.extra_catalogs.iter().chain(options.inline_catalogs).cloned().collect();
    let registry = build_catalog_registry(&all)?;
    let target = [catalog_id, options.surface_catalog_id].into_iter().flatten().find(|id| !id.is_empty()).unwrap_or(A2UI_BASIC_CATALOG_ID);
    Ok(registry.get(target).and_then(|catalog| catalog.function_def(name)).map(|def| FoundFunction {
        catalog_id: target.to_owned(),
        name: name.to_owned(),
        def,
    }))
}

/// What a check of a function's return value found.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ReturnCheck {
    pub valid: bool,
    pub message: Option<String>,
}

impl ReturnCheck {
    fn ok() -> Self {
        Self { valid: true, message: None }
    }

    fn no(message: impl Into<String>) -> Self {
        Self { valid: false, message: Some(message.into()) }
    }

    pub fn to_value(&self) -> Value {
        match &self.message {
            Some(message) => json!({ "valid": self.valid, "message": message }),
            None => json!({ "valid": self.valid }),
        }
    }
}

/// `typeof value`, for the messages.
fn type_of(value: Option<&Value>) -> &'static str {
    match value {
        None => "undefined",
        Some(Value::Bool(_)) => "boolean",
        Some(Value::Number(_)) => "number",
        Some(Value::String(_)) => "string",
        Some(Value::Null | Value::Array(_) | Value::Object(_)) => "object",
    }
}

/// Checks what a function returned against its declared `returnType`.
pub fn validate_function_return_value(value: Option<&Value>, def: Option<&Value>) -> ReturnCheck {
    let Some(def) = def.filter(|def| truthy(Some(def))) else { return ReturnCheck::no("Unknown function definition.") };
    let declared = def.prop("returnType").filter(|declared| truthy(Some(declared)));
    let kind = declared.and_then(Value::as_str);
    match (declared, kind) {
        (None, _) | (_, Some("any")) => ReturnCheck::ok(),
        (_, Some("void")) => {
            if matches!(value, None | Some(Value::Null)) {
                ReturnCheck::ok()
            } else {
                ReturnCheck::no("Function declared returnType \"void\" must return null/undefined.")
            }
        }
        (_, Some("string")) => {
            if matches!(value, Some(Value::String(_))) {
                ReturnCheck::ok()
            } else {
                ReturnCheck::no(format!("Expected string return value, got {}.", type_of(value)))
            }
        }
        (_, Some("number")) => {
            if matches!(value, Some(Value::Number(_))) {
                ReturnCheck::ok()
            } else {
                ReturnCheck::no(format!("Expected finite number return value, got {}.", type_of(value)))
            }
        }
        (_, Some("boolean")) => {
            if matches!(value, Some(Value::Bool(_))) {
                ReturnCheck::ok()
            } else {
                ReturnCheck::no(format!("Expected boolean return value, got {}.", type_of(value)))
            }
        }
        (_, Some("array")) => {
            if matches!(value, Some(Value::Array(_))) {
                ReturnCheck::ok()
            } else {
                ReturnCheck::no("Expected array return value.")
            }
        }
        (_, Some("object")) => {
            if matches!(value, Some(Value::Object(_))) {
                ReturnCheck::ok()
            } else {
                ReturnCheck::no("Expected plain JSON object return value.")
            }
        }
        (_, Some("validationResult")) => {
            if !value.is_some_and(|value| value.prop("valid").is_some_and(Value::is_boolean)) {
                return ReturnCheck::no("Expected ValidationResult object with boolean \"valid\".");
            }
            match value.and_then(|value| value.prop("severity")) {
                Some(severity) if !matches!(severity.as_str(), Some("error" | "warning" | "info")) => {
                    ReturnCheck::no(format!("Invalid ValidationResult severity \"{}\".", js::string(severity)))
                }
                _ => ReturnCheck::ok(),
            }
        }
        (Some(other), _) => ReturnCheck::no(format!("Unsupported returnType \"{}\".", js::string(other))),
    }
}
