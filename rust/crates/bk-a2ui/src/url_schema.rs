//! Links inside the data of a card whose catalog is a JSON Schema. A schema marks the fields that
//! hold links with `x-a2ui-url-context`; a marked field is checked wherever its data comes from, and a
//! mark that can't be honoured is refused instead of leaving a link unchecked. Follows the end of
//! `a2ui-url.mjs`.

use std::collections::{HashMap, HashSet, VecDeque};

use serde_json::Value;

use crate::util::Map;

use crate::consts::OBJECT_PROTOTYPE_NAMES;
use crate::util::{Prop, Result, bail, entries};

const MARK: &str = "x-a2ui-url-context";
const BRANCHES: [&str; 3] = ["allOf", "anyOf", "oneOf"];
const CONTEXTS: [&str; 3] = ["media", "navigation", "embed"];
const PRIORITIES: [&str; 4] = ["none", "media", "navigation", "embed"];
const LITERALS: [&str; 4] = ["default", "examples", "enum", "const"];
const UNSUPPORTED_MAPS: [&str; 4] = ["patternProperties", "dependentSchemas", "definitions", "functions"];

/// What JavaScript finds for a name an object has from its prototype: a function, which no schema walk
/// treats as a schema but which is not "nothing" either.
static INHERITED: Value = Value::Bool(false);

fn identity(node: &Value) -> usize {
    std::ptr::from_ref(node) as usize
}

fn is_container(value: &Value) -> bool {
    value.is_object() || value.is_array()
}

/// The schema a local `$ref` ("#/$defs/Name") points at.
fn local_definition<'a>(schema: &'a Value, defs: Option<&'a Value>) -> Option<&'a Value> {
    let reference = schema.prop("$ref")?.as_str()?;
    let name = reference.strip_prefix("#/$defs/")?.replace("~1", "/").replace("~0", "~");
    match defs? {
        Value::Object(fields) => fields.get(&name),
        Value::Array(items) => name.parse::<usize>().ok().and_then(|at| items.get(at)),
        _ => None,
    }
}

/// The values of an object or a list.
fn values(node: &Value) -> Vec<&Value> {
    match node {
        Value::Object(fields) => entries(fields).into_iter().map(|(_, value)| value).collect(),
        Value::Array(items) => items.iter().collect(),
        _ => Vec::new(),
    }
}

/// `Object.entries` of an object or a list.
fn pairs(node: &Value) -> Vec<(String, &Value)> {
    match node {
        Value::Object(fields) => entries(fields).into_iter().map(|(key, value)| (key.clone(), value)).collect(),
        Value::Array(items) => items.iter().enumerate().map(|(at, value)| (at.to_string(), value)).collect(),
        _ => Vec::new(),
    }
}

/// All the schemas that apply at one property: the given ones, what their `$ref`s point at, and the
/// choices of their `allOf`, `anyOf` and `oneOf`. Each once.
fn schemas_at<'a>(nodes: &[Option<&'a Value>], defs: Option<&'a Value>) -> Vec<&'a Value> {
    let mut list: Vec<&'a Value> = Vec::new();
    let mut seen: HashSet<usize> = HashSet::new();
    let add = |node: Option<&'a Value>, list: &mut Vec<&'a Value>, seen: &mut HashSet<usize>| {
        if let Some(node) = node.filter(|node| is_container(node))
            && seen.insert(identity(node))
        {
            list.push(node);
        }
    };
    for node in nodes {
        add(*node, &mut list, &mut seen);
    }
    let mut at = 0;
    while at < list.len() {
        let node = list[at];
        at += 1;
        add(local_definition(node, defs), &mut list, &mut seen);
        for key in BRANCHES {
            if let Some(choices) = node.prop(key).and_then(Value::as_array) {
                for choice in choices {
                    add(Some(choice), &mut list, &mut seen);
                }
            }
        }
    }
    list
}

const STRING: u8 = 1;
const STRING_LIST: u8 = 2;
const EITHER: u8 = STRING | STRING_LIST;

/// Which of the two shapes that can carry links (a text, a list of texts) a schema still allows.
/// Constraints at the same node intersect; `anyOf` and `oneOf` need at least one possible branch.
fn url_shapes<'a>(node: &'a Value, defs: Option<&'a Value>, shapes: &mut impl FnMut(Option<&'a Value>) -> u8) -> u8 {
    let types: Vec<&Value> = match node.prop("type") {
        None => Vec::new(),
        Some(Value::Array(items)) => items.iter().collect(),
        Some(other) => vec![other],
    };
    let has = |name: &str| node.prop("type").is_none_or(|_| types.iter().any(|kind| kind.as_str() == Some(name)));
    let mut possible = if has("string") { STRING } else { 0 };
    if has("array") && shapes(node.prop("items")) & STRING != 0 {
        possible |= STRING_LIST;
    }
    possible &= shapes(local_definition(node, defs));
    if let Some(branches) = node.prop("allOf").and_then(Value::as_array) {
        for branch in branches {
            possible &= shapes(Some(branch));
        }
    }
    for key in ["anyOf", "oneOf"] {
        if let Some(branches) = node.prop(key).and_then(Value::as_array) {
            possible &= branches.iter().fold(0, |mask, branch| mask | shapes(Some(branch)));
        }
    }
    possible
}

/// A recursive reference starts unconstrained. A node's dependents are revisited when a shape is
/// ruled out, so a cycle can't cache an answer that depends on the order of visits.
fn validate_url_shapes<'a>(marked: &[&'a Value], defs: Option<&'a Value>) -> Result<()> {
    let marked_ids: HashSet<usize> = marked.iter().map(|node| identity(node)).collect();
    let mut pending: VecDeque<&'a Value> = marked.iter().copied().collect();
    let mut waiting: HashSet<usize> = marked_ids.clone();
    let mut shapes: HashMap<usize, u8> = HashMap::new();
    let mut parents: HashMap<usize, Vec<&'a Value>> = HashMap::new();
    while let Some(node) = pending.pop_front() {
        waiting.remove(&identity(node));
        let mut visit = |child: Option<&'a Value>| -> u8 {
            let Some(child) = child else { return EITHER };
            if child == &Value::Bool(false) {
                return 0;
            }
            if !is_container(child) {
                return EITHER;
            }
            let listed = parents.entry(identity(child)).or_default();
            if !listed.iter().any(|known| identity(known) == identity(node)) {
                listed.push(node);
            }
            if !shapes.contains_key(&identity(child)) && waiting.insert(identity(child)) {
                pending.push_back(child);
            }
            shapes.get(&identity(child)).copied().unwrap_or(EITHER)
        };
        let possible = url_shapes(node, defs, &mut visit);
        if possible == 0 && marked_ids.contains(&identity(node)) {
            bail!("Invalid {MARK}: expected a string or list of strings.");
        }
        let previous = shapes.get(&identity(node)).copied().unwrap_or(EITHER);
        shapes.insert(identity(node), possible);
        if possible != previous {
            for parent in parents.get(&identity(node)).cloned().unwrap_or_default() {
                if waiting.insert(identity(parent)) {
                    pending.push_back(parent);
                }
            }
        }
    }
    Ok(())
}

struct Annotations<'a> {
    root: &'a Value,
    defs: Option<&'a Value>,
    seen: [HashSet<usize>; 2],
    marked: Vec<&'a Value>,
}

impl<'a> Annotations<'a> {
    fn visit(&mut self, node: Option<&'a Value>, supported: bool) -> Result<()> {
        let Some(node) = node.filter(|node| is_container(node)) else { return Ok(()) };
        if !self.seen[usize::from(supported)].insert(identity(node)) {
            return Ok(());
        }
        if let Some(mark) = node.as_object().and_then(|fields| fields.get(MARK))
            && mark.as_str() != Some("none")
        {
            if !supported || !mark.as_str().is_some_and(|mark| CONTEXTS.contains(&mark)) {
                bail!("Invalid or unsupported {MARK} annotation.");
            }
            self.marked.push(node);
        }
        self.visit(local_definition(node, self.defs), supported)?;
        for (key, child) in pairs(node) {
            if !is_container(child) || LITERALS.contains(&key.as_str()) {
                continue;
            }
            let at_root = identity(node) == identity(self.root);
            if key == "properties" || (at_root && (key == "components" || key == "$defs")) || BRANCHES.contains(&key.as_str()) {
                for sub in values(child) {
                    self.visit(Some(sub), supported)?;
                }
            } else if UNSUPPORTED_MAPS.contains(&key.as_str()) {
                for sub in values(child) {
                    self.visit(Some(sub), false)?;
                }
            } else {
                self.visit(Some(child), supported && (key == "items" || key == "additionalProperties"))?;
            }
        }
        Ok(())
    }
}

/// Refuses annotations that aren't supported instead of leaving a link unchecked.
pub fn validate_url_annotations(catalog: &Value) -> Result<()> {
    let defs = catalog.prop("$defs");
    let mut walk = Annotations { root: catalog, defs, seen: [HashSet::new(), HashSet::new()], marked: Vec::new() };
    walk.visit(Some(catalog), true)?;
    let marked = std::mem::take(&mut walk.marked);
    validate_url_shapes(&marked, defs)
}

/// A step from a card's root to a value in it.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum PathSegment {
    Key(String),
    Index(usize),
}

impl PathSegment {
    pub fn to_value(&self) -> Value {
        match self {
            PathSegment::Key(key) => Value::String(key.clone()),
            PathSegment::Index(at) => Value::from(*at),
        }
    }
}

fn priority(schema: &Value) -> usize {
    schema.prop(MARK).and_then(Value::as_str).and_then(|mark| PRIORITIES.iter().position(|name| *name == mark)).unwrap_or(0)
}

/// Whether any schema reachable by data (items, extra properties, named properties) carries a mark.
/// An unrelated binding must not read the model or run a call.
fn contains_url<'a>(schemas: &[&'a Value], defs: Option<&'a Value>) -> bool {
    let mut list: Vec<&'a Value> = schemas.to_vec();
    let mut seen: HashSet<usize> = list.iter().map(|node| identity(node)).collect();
    let mut at = 0;
    while at < list.len() {
        let node = list[at];
        at += 1;
        if node.prop(MARK).and_then(Value::as_str).is_some_and(|mark| CONTEXTS.contains(&mark)) {
            return true;
        }
        let mut children: Vec<Option<&'a Value>> = vec![node.prop("items"), node.prop("additionalProperties")];
        if let Some(properties) = node.prop("properties").filter(|properties| !properties.is_null()) {
            children.extend(values(properties).into_iter().map(Some));
        }
        for child in schemas_at(&children, defs) {
            if seen.insert(identity(child)) {
                list.push(child);
            }
        }
    }
    false
}

/// The schema of one named property of a schema; the schema for any other name when it has none.
fn property_schema<'a>(schema: &'a Value, key: &str) -> Option<&'a Value> {
    let properties = schema.prop("properties").filter(|properties| !properties.is_null());
    let own =
        properties.and_then(|properties| properties.prop(key)).or_else(|| properties.filter(|_| OBJECT_PROTOTYPE_NAMES.contains(&key)).map(|_| &INHERITED));
    match own {
        Some(found) if !found.is_null() => Some(found),
        _ => schema.prop("additionalProperties"),
    }
}

/// What looks at a string found at a path and says what is wrong with it.
type Check<'f> = dyn FnMut(&str, &str, &[PathSegment]) -> Option<String> + 'f;

struct Resolver<'a, 'f> {
    defs: Option<&'a Value>,
    resolve: &'f dyn Fn(&Value) -> Option<Value>,
    check: &'f mut Check<'f>,
}

impl<'a> Resolver<'a, '_> {
    fn walk(&mut self, input: &Value, nodes: &[Option<&'a Value>], inherited: usize, path: &mut Vec<PathSegment>, bound: bool) -> Option<Value> {
        let schemas = schemas_at(nodes, self.defs);
        if schemas.is_empty() && inherited == 0 {
            return Some(input.clone());
        }
        let rank = schemas.iter().fold(inherited, |most, schema| most.max(priority(schema)));
        let binding = !bound && !path.is_empty() && (input.prop("@path").is_some() || input.prop("@call").is_some());
        if binding && rank == 0 && !contains_url(&schemas, self.defs) {
            return Some(input.clone());
        }
        let value = if binding { (self.resolve)(input)? } else { input.clone() };
        if let Value::String(text) = &value
            && rank != 0
        {
            return (self.check)(text, PRIORITIES[rank], path).map(Value::String);
        }
        match value {
            Value::Array(items) => {
                let item_schemas: Vec<Option<&'a Value>> = schemas.iter().copied().map(|schema| schema.prop("items")).collect();
                let mut out = Vec::new();
                for (at, item) in items.iter().enumerate() {
                    path.push(PathSegment::Index(at));
                    let walked = self.walk(item, &item_schemas, rank, path, bound || binding);
                    path.pop();
                    out.extend(walked);
                }
                Some(Value::Array(out))
            }
            Value::Object(fields) => {
                let mut result: Map = fields.clone();
                for (key, item) in entries(&fields) {
                    if path.is_empty() && ["id", "component", "@catalogId", "action"].contains(&key.as_str()) {
                        continue;
                    }
                    let props: Vec<Option<&'a Value>> = schemas.iter().copied().map(|schema| property_schema(schema, key)).collect();
                    path.push(PathSegment::Key(key.clone()));
                    let walked = self.walk(item, &props, 0, path, bound || binding);
                    path.pop();
                    match walked {
                        Some(walked) => {
                            result.insert(key.clone(), walked);
                        }
                        None => {
                            result.shift_remove(key);
                        }
                    }
                }
                Some(Value::Object(result))
            }
            other => Some(other),
        }
    }
}

/// A component with the links in its data checked. Only data the schema covers is resolved, and data
/// never becomes another binding, nor are the action descriptors of an unknown component replaced.
///
/// `resolve` reads a binding, `check` decides on a link (with its context and where it is) and
/// returns the link to use or none to drop it.
pub fn resolve_catalog_urls(component: &Value, catalog: &Value, resolve: &dyn Fn(&Value) -> Option<Value>, check: &mut Check<'_>) -> Value {
    let name = component.prop("component").and_then(Value::as_str);
    let schema = name.and_then(|name| catalog.prop("components")?.prop(name));
    let Some(schema) = schema.filter(|schema| !schema.is_null()) else { return component.clone() };
    let mut resolver = Resolver { defs: catalog.prop("$defs"), resolve, check };
    resolver.walk(component, &[Some(schema)], 0, &mut Vec::new(), false).unwrap_or_else(|| component.clone())
}
