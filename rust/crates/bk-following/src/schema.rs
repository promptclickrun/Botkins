//! A small checker for JSON documents that reads like the `zod` schemas of `contract.mjs`, and says what is wrong in the same words.
//!
//! The JavaScript host parses every saved row and every command with `zod`: an object gives back only the fields its schema names, in the
//! schema's order, and a `strictObject` refuses any other. The words of a refusal reach a model when a tool gives a bad value, so they are
//! `zod`'s own: a list of issues written as indented JSON.

use std::sync::Arc;

use bk_base::{
    Json, Map, Value, js,
    json::{json, whole},
};

/// The largest whole number JavaScript holds exactly.
pub const MAX_SAFE: i64 = 9_007_199_254_740_991;

/// A text shape that a string must match, with the source of its regular expression as `zod` prints it.
pub struct Pattern {
    pub source: &'static str,
    pub test: fn(&str) -> bool,
}

/// One part of the path to what is wrong.
#[derive(Clone, Debug, PartialEq)]
pub enum Step {
    Key(String),
    Index(usize),
}

/// What is wrong with a document: the issues, as `zod` lists them.
#[derive(Clone, Debug, PartialEq)]
pub struct Issues(pub Vec<Value>);

impl Issues {
    /// What a thrown `ZodError` says: the issues as JSON, two spaces to the level.
    pub fn message(&self) -> String {
        js::stringify_indented(&Value::Array(self.0.clone()), 2)
    }
}

/// One issue found, and whether `zod` goes on with the checks that come after it (a failed check does, a wrong type or shape does not).
pub struct Item {
    issue: Value,
    soft: bool,
}

type Sink = Vec<Item>;

fn hard(items: &[Item]) -> bool {
    items.iter().any(|item| !item.soft)
}

fn push(issues: &mut Sink, issue: Value, soft: bool) {
    issues.push(Item { issue, soft });
}

type Check = fn(&Value) -> bool;
type ListCheck = fn(&[Value]) -> bool;

/// What a value has to be.
#[derive(Clone)]
pub enum Schema {
    Str(Vec<Rule>),
    Int(Sign),
    Number,
    Bool,
    Null,
    Lit(Value),
    Enum(&'static [&'static str]),
    Array { item: Box<Schema>, min: usize, check: Option<ListCheck> },
    Object(Arc<Object>),
    Tagged { key: &'static str, options: Vec<(&'static str, Schema)> },
    Union(Vec<Schema>),
    Nullable(Box<Schema>),
    Unknown,
    Refined(Box<Schema>, Check),
}

/// What a whole number may be.
#[derive(Clone, Copy, PartialEq, Eq)]
pub enum Sign {
    Any,
    NonNegative,
    Positive,
}

/// One check of a string.
#[derive(Clone)]
pub enum Rule {
    Min(usize),
    Max(usize),
    Matches(&'static Pattern),
    Passes(fn(&str) -> bool),
}

/// A field of an object.
#[derive(Clone)]
pub struct Field {
    pub name: &'static str,
    pub schema: Schema,
    pub optional: bool,
}

/// An object: the fields it has, in order, and whether another one is refused.
pub struct Object {
    pub fields: Vec<Field>,
    pub strict: bool,
}

/// `z.string()`.
pub fn string() -> Schema {
    Schema::Str(Vec::new())
}

/// `z.number().int()`, within the integers JavaScript holds exactly.
pub fn int() -> Schema {
    Schema::Int(Sign::Any)
}

/// `z.boolean()`.
pub fn boolean() -> Schema {
    Schema::Bool
}

/// `z.number()`.
pub fn number() -> Schema {
    Schema::Number
}

/// `z.unknown()`: anything, and nothing at all.
pub fn unknown() -> Schema {
    Schema::Unknown
}

/// `z.null()`.
pub fn null() -> Schema {
    Schema::Null
}

/// `z.literal(value)`.
pub fn literal(value: impl Into<Value>) -> Schema {
    Schema::Lit(value.into())
}

/// `z.enum(values)`.
pub fn choice(values: &'static [&'static str]) -> Schema {
    Schema::Enum(values)
}

/// `z.array(item)`.
pub fn list(item: Schema) -> Schema {
    Schema::Array { item: Box::new(item), min: 0, check: None }
}

/// `z.union(options)`: the first that fits.
pub fn union(options: Vec<Schema>) -> Schema {
    Schema::Union(options)
}

/// `z.discriminatedUnion(key, options)`.
pub fn tagged(key: &'static str, options: Vec<(&'static str, Schema)>) -> Schema {
    Schema::Tagged { key, options }
}

/// A field that has to be there.
pub fn field(name: &'static str, schema: Schema) -> Field {
    Field { name, schema, optional: false }
}

/// A field that may be missing.
pub fn optional(name: &'static str, schema: Schema) -> Field {
    Field { name, schema, optional: true }
}

/// `z.strictObject(...)`.
pub fn strict(fields: Vec<Field>) -> Schema {
    Schema::Object(Arc::new(Object { fields, strict: true }))
}

/// `z.object(...)`: other fields are left out of what it gives.
pub fn plain(fields: Vec<Field>) -> Schema {
    Schema::Object(Arc::new(Object { fields, strict: false }))
}

impl Schema {
    /// `.min(count)`: of a string's characters or a list's items.
    pub fn min(self, count: usize) -> Self {
        match self {
            Self::Str(mut rules) => {
                rules.push(Rule::Min(count));
                Self::Str(rules)
            }
            Self::Array { item, check, .. } => Self::Array { item, min: count, check },
            other => other,
        }
    }

    /// `.max(count)` of a string.
    pub fn max(self, count: usize) -> Self {
        match self {
            Self::Str(mut rules) => {
                rules.push(Rule::Max(count));
                Self::Str(rules)
            }
            other => other,
        }
    }

    /// `.regex(pattern)`.
    pub fn matching(self, pattern: &'static Pattern) -> Self {
        match self {
            Self::Str(mut rules) => {
                rules.push(Rule::Matches(pattern));
                Self::Str(rules)
            }
            other => other,
        }
    }

    /// A check of a string that says only "Invalid input".
    pub fn satisfying(self, test: fn(&str) -> bool) -> Self {
        match self {
            Self::Str(mut rules) => {
                rules.push(Rule::Passes(test));
                Self::Str(rules)
            }
            other => other,
        }
    }

    /// `.nonnegative()`.
    pub fn non_negative(self) -> Self {
        match self {
            Self::Int(_) => Self::Int(Sign::NonNegative),
            other => other,
        }
    }

    /// `.positive()`.
    pub fn positive(self) -> Self {
        match self {
            Self::Int(_) => Self::Int(Sign::Positive),
            other => other,
        }
    }

    /// Every item of a list is checked together: `.refine(ids => ...)`.
    pub fn all(self, test: ListCheck) -> Self {
        match self {
            Self::Array { item, min, .. } => Self::Array { item, min, check: Some(test) },
            other => other,
        }
    }

    /// `.nullable()`.
    pub fn nullable(self) -> Self {
        Self::Nullable(Box::new(self))
    }

    /// `.refine(test)` on what was parsed. It runs only when nothing else is wrong.
    pub fn refine(self, test: Check) -> Self {
        Self::Refined(Box::new(self), test)
    }

    /// What this gives for the document, or what is wrong with it. A field that is missing is `None`.
    pub fn check(&self, value: Option<&Value>) -> Result<Value, Issues> {
        let mut issues = Sink::new();
        let out = self.read(value, &mut Vec::new(), &mut issues);
        match out {
            Some(out) if issues.is_empty() => Ok(out),
            _ => Err(Issues(issues.into_iter().map(|item| item.issue).collect())),
        }
    }

    /// `schema.parse(value)`.
    pub fn parse(&self, value: &Value) -> Result<Value, Issues> {
        self.check(Some(value))
    }

    /// `schema.safeParse(value).data`: what it gives, or nothing.
    pub fn safe(&self, value: &Value) -> Option<Value> {
        self.parse(value).ok()
    }

    /// Whether the document is whole (`safeParse(value).success`).
    pub fn is(&self, value: &Value) -> bool {
        self.safe(value).is_some()
    }

    /// What the schema takes from the value. It is `None` only when the value has the wrong type or shape; a failed check still gives the value, and the issue goes to `issues`.
    fn read(&self, value: Option<&Value>, path: &mut Vec<Step>, issues: &mut Sink) -> Option<Value> {
        match self {
            Self::Str(rules) => read_string(rules, value, path, issues),
            Self::Int(sign) => read_int(*sign, value, path, issues),
            Self::Number => match value {
                Some(Value::Number(n)) if n.as_f64().is_some_and(f64::is_finite) => Some(value?.clone()),
                _ => invalid_type("number", None, value, path, issues),
            },
            Self::Bool => match value {
                Some(Value::Bool(_)) => value.cloned(),
                _ => invalid_type("boolean", None, value, path, issues),
            },
            Self::Null => match value {
                Some(Value::Null) => Some(Value::Null),
                _ => invalid_type("null", None, value, path, issues),
            },
            Self::Lit(want) => {
                if value.is_some_and(|got| same(got, want)) {
                    value.cloned()
                } else {
                    let issue = json!({"code": "invalid_value", "values": [want], "path": path_value(path), "message": format!("Invalid input: expected {}", js::stringify(want))});
                    push(issues, issue, false);
                    None
                }
            }
            Self::Enum(values) => match value {
                Some(Value::String(got)) if values.contains(&got.as_str()) => value.cloned(),
                _ => {
                    let shown: Vec<String> = values.iter().map(|value| js::quoted(value)).collect();
                    let issue = json!({"code": "invalid_value", "values": values, "path": path_value(path), "message": format!("Invalid option: expected one of {}", shown.join("|"))});
                    push(issues, issue, false);
                    None
                }
            },
            Self::Array { item, min, check } => {
                let before = issues.len();
                let items = match value {
                    Some(Value::Array(items)) => items.as_slice(),
                    // A text has a length too, so the length check still runs after the wrong type is found.
                    Some(Value::String(text)) => {
                        invalid_type("array", None, value, path, issues);
                        if text.chars().count() < *min {
                            let issue = json!({"origin": "string", "code": "too_small", "minimum": min, "inclusive": true, "path": path_value(path),
                                "message": format!("Too small: expected string to have >={min} characters")});
                            push(issues, issue, true);
                        }
                        return None;
                    }
                    _ => return invalid_type("array", None, value, path, issues),
                };
                let mut out = Vec::with_capacity(items.len());
                for (at, one) in items.iter().enumerate() {
                    path.push(Step::Index(at));
                    out.extend(item.read(Some(one), path, issues));
                    path.pop();
                }
                // The length check runs even when an item was wrong; the check of the whole list only when every item was fit to be checked.
                if items.len() < *min {
                    let issue = json!({"origin": "array", "code": "too_small", "minimum": min, "inclusive": true, "path": path_value(path),
                        "message": format!("Too small: expected array to have >={min} items")});
                    push(issues, issue, true);
                }
                if !hard(&issues[before..]) && check.is_some_and(|check| !check(&out)) {
                    push(issues, custom(path), true);
                }
                Some(Value::Array(out))
            }
            Self::Object(object) => read_object(object, value, path, issues),
            Self::Tagged { key, options } => {
                let Some(Value::Object(map)) = value else {
                    let issue = json!({"code": "invalid_type", "expected": "object", "path": path_value(path),
                        "message": format!("Invalid input: expected object, received {}", type_name(value))});
                    push(issues, issue, false);
                    return None;
                };
                let found = map.get(*key).and_then(Value::as_str).and_then(|tag| options.iter().find(|(name, _)| *name == tag));
                match found {
                    Some((_, schema)) => schema.read(value, path, issues),
                    None => {
                        let names: Vec<&str> = options.iter().map(|(name, _)| *name).collect();
                        let shown: Vec<String> = names.iter().map(|name| format!("'{name}'")).collect();
                        let mut at = path.clone();
                        at.push(Step::Key((*key).to_owned()));
                        let issue = json!({"code": "invalid_union", "errors": [], "note": "No matching discriminator", "discriminator": key, "options": names,
                            "path": path_value(&at), "message": format!("Invalid discriminator value. Expected {}", shown.join(" | "))});
                        push(issues, issue, false);
                        None
                    }
                }
            }
            Self::Union(options) => {
                let mut errors = Vec::new();
                let mut open = Vec::new();
                for (at, option) in options.iter().enumerate() {
                    let mut own = Sink::new();
                    // The paths in what each option found start at the union, not at the document.
                    if let Some(out) = option.read(value, &mut Vec::new(), &mut own)
                        && own.is_empty()
                    {
                        return Some(out);
                    }
                    if !hard(&own) {
                        open.push(at);
                    }
                    errors.push(Value::Array(own.into_iter().map(|item| item.issue).collect()));
                }
                // When only one option failed on checks alone (not on shape), its own words say what is wrong.
                if let [at] = open[..] {
                    return options[at].read(value, path, issues);
                }
                push(issues, json!({"code": "invalid_union", "errors": errors, "path": path_value(path), "message": "Invalid input"}), false);
                None
            }
            Self::Nullable(inner) => match value {
                Some(Value::Null) => Some(Value::Null),
                other => inner.read(other, path, issues),
            },
            Self::Unknown => value.cloned(),
            Self::Refined(inner, test) => {
                let before = issues.len();
                let out = inner.read(value, path, issues)?;
                if !hard(&issues[before..]) && !test(&out) {
                    push(issues, custom(path), true);
                }
                Some(out)
            }
        }
    }
}

fn custom(path: &[Step]) -> Value {
    json!({"code": "custom", "path": path_value(path), "message": "Invalid input"})
}

fn path_value(path: &[Step]) -> Value {
    Value::Array(
        path.iter()
            .map(|step| match step {
                Step::Key(key) => Value::String(key.clone()),
                Step::Index(at) => Value::from(*at),
            })
            .collect(),
    )
}

/// What `zod` calls the type of a value in "received …".
fn type_name(value: Option<&Value>) -> &'static str {
    match value {
        None => "undefined",
        Some(Value::Null) => "null",
        Some(Value::Bool(_)) => "boolean",
        Some(Value::Number(_)) => "number",
        Some(Value::String(_)) => "string",
        Some(Value::Array(_)) => "array",
        Some(Value::Object(_)) => "object",
    }
}

fn invalid_type(expected: &str, format: Option<&str>, value: Option<&Value>, path: &[Step], issues: &mut Sink) -> Option<Value> {
    let mut issue = Map::new();
    issue.insert("expected".into(), expected.into());
    if let Some(format) = format {
        issue.insert("format".into(), format.into());
    }
    issue.insert("code".into(), "invalid_type".into());
    issue.insert("path".into(), path_value(path));
    issue.insert("message".into(), format!("Invalid input: expected {expected}, received {}", type_name(value)).into());
    push(issues, Value::Object(issue), false);
    None
}

/// `===` of two JSON values: numbers by value.
fn same(a: &Value, b: &Value) -> bool {
    match (a, b) {
        (Value::Number(x), Value::Number(y)) => x.as_f64() == y.as_f64(),
        _ => a == b,
    }
}

fn read_string(rules: &[Rule], value: Option<&Value>, path: &[Step], issues: &mut Sink) -> Option<Value> {
    // A list has a length too, so the length checks go on after the wrong type is found.
    let (length, origin, unit, text) = match value {
        // `zod` counts what a person would count: code points, not UTF-16 units.
        Some(Value::String(text)) => (text.chars().count(), "string", "characters", Some(text)),
        Some(Value::Array(items)) => {
            invalid_type("string", None, value, path, issues);
            (items.len(), "array", "items", None)
        }
        _ => return invalid_type("string", None, value, path, issues),
    };
    for rule in rules {
        match rule {
            Rule::Min(min) if length < *min => push(
                issues,
                json!({"origin": origin, "code": "too_small", "minimum": min, "inclusive": true, "path": path_value(path), "message": format!("Too small: expected {origin} to have >={min} {unit}")}),
                true,
            ),
            Rule::Max(max) if length > *max => push(
                issues,
                json!({"origin": origin, "code": "too_big", "maximum": max, "inclusive": true, "path": path_value(path), "message": format!("Too big: expected {origin} to have <={max} {unit}")}),
                true,
            ),
            Rule::Matches(pattern) if text.is_some_and(|text| !(pattern.test)(text)) => push(
                issues,
                json!({"origin": "string", "code": "invalid_format", "format": "regex", "pattern": pattern.source, "path": path_value(path),
                    "message": format!("Invalid string: must match pattern {}", pattern.source)}),
                true,
            ),
            Rule::Passes(test) if text.is_some_and(|text| !test(text)) => push(issues, custom(path), true),
            _ => {}
        }
    }
    text.and_then(|_| value.cloned())
}

fn read_int(sign: Sign, value: Option<&Value>, path: &[Step], issues: &mut Sink) -> Option<Value> {
    let Some(Value::Number(_)) = value else { return invalid_type("number", None, value, path, issues) };
    let Some(whole_number) = whole(value?) else { return invalid_type("int", Some("safeint"), value, path, issues) };
    if whole_number.abs() > MAX_SAFE {
        let issue = if whole_number > 0 {
            json!({"code": "too_big", "maximum": MAX_SAFE, "note": "Integers must be within the safe integer range.", "origin": "int", "inclusive": true,
                "path": path_value(path), "message": format!("Too big: expected int to be <={MAX_SAFE}")})
        } else {
            json!({"code": "too_small", "minimum": -MAX_SAFE, "note": "Integers must be within the safe integer range.", "origin": "int", "inclusive": true,
                "path": path_value(path), "message": format!("Too small: expected int to be >={}", -MAX_SAFE)})
        };
        push(issues, issue, true);
    }
    match sign {
        Sign::NonNegative if whole_number < 0 => {
            push(
                issues,
                json!({"origin": "number", "code": "too_small", "minimum": 0, "inclusive": true, "path": path_value(path), "message": "Too small: expected number to be >=0"}),
                true,
            );
        }
        Sign::Positive if whole_number <= 0 => {
            push(
                issues,
                json!({"origin": "number", "code": "too_small", "minimum": 0, "inclusive": false, "path": path_value(path), "message": "Too small: expected number to be >0"}),
                true,
            );
        }
        _ => {}
    }
    Some(Value::from(whole_number))
}

fn read_object(object: &Object, value: Option<&Value>, path: &mut Vec<Step>, issues: &mut Sink) -> Option<Value> {
    let Some(Value::Object(map)) = value else { return invalid_type("object", None, value, path, issues) };
    let mut out = Map::new();
    for field in &object.fields {
        let given = map.get(field.name);
        if field.optional && given.is_none() {
            continue;
        }
        path.push(Step::Key(field.name.to_owned()));
        let read = field.schema.read(given, path, issues);
        path.pop();
        if let Some(read) = read {
            out.insert(field.name.into(), read);
        }
    }
    if object.strict {
        let extra: Vec<&String> = map.keys().filter(|key| !object.fields.iter().any(|field| field.name == key.as_str())).collect();
        if !extra.is_empty() {
            let shown: Vec<String> = extra.iter().map(|key| js::quoted(key)).collect();
            let message = if extra.len() == 1 { format!("Unrecognized key: {}", shown[0]) } else { format!("Unrecognized keys: {}", shown.join(", ")) };
            push(issues, json!({"code": "unrecognized_keys", "keys": extra, "path": path_value(path), "message": message}), false);
        }
    }
    Some(Value::Object(out))
}

/// The text of a field, when it is there.
pub fn text<'a>(value: &'a Value, key: &str) -> &'a str {
    value.text(key).unwrap_or_default()
}
