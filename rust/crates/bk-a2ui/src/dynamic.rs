//! Values in a card that are not written out: `{"@path": ...}` reads the card's data, `{"@call": ...}`
//! runs a catalog function. Follows `a2ui.mjs` from `coerceBool` to `evaluateFunctionCall`.

use std::sync::LazyLock;

use bk_base::js;
use bk_base::json::number;
use regex::Regex;
use serde_json::{Value, json};

use crate::util::Map;

use crate::data::get_at;
use crate::format;
use crate::util::{Prop, WS, js_regex};

/// Where a value is read: the list item it sits in, and the theme the viewer uses.
#[derive(Clone, Debug, Default, PartialEq)]
pub struct Ctx {
    /// The JSON Pointer of the list item being drawn; none at the top of the card.
    pub scope_path: Option<String>,
    /// The position of that item in its list.
    pub item_index: Option<f64>,
    /// "dark" or "light".
    pub theme_mode: Option<String>,
}

impl Ctx {
    /// The top of a card.
    pub fn root() -> Self {
        Self::default()
    }

    /// A list item.
    pub fn item(scope_path: impl Into<String>, item_index: usize) -> Self {
        Self { scope_path: Some(scope_path.into()), item_index: Some(item_index as f64), theme_mode: None }
    }

    /// A context from the JSON object a renderer sends (`scopePath`, `itemIndex`, `themeMode`).
    pub fn from_value(value: &Value) -> Self {
        Self {
            scope_path: value.prop("scopePath").and_then(Value::as_str).filter(|path| !path.is_empty()).map(str::to_owned),
            item_index: value.prop("itemIndex").and_then(Value::as_f64),
            theme_mode: value.prop("themeMode").and_then(Value::as_str).map(str::to_owned),
        }
    }

    /// The scope path, or "" at the top.
    pub fn scope(&self) -> &str {
        self.scope_path.as_deref().unwrap_or("")
    }
}

/// How a value counts as true in a card: a validation result by its `valid`, a number unless zero,
/// text, a list or an object unless empty.
pub fn coerce_bool(value: Option<&Value>) -> bool {
    match value {
        Some(Value::Object(fields)) => match fields.get("valid") {
            Some(Value::Bool(valid)) => *valid,
            _ => !fields.is_empty(),
        },
        Some(Value::Bool(yes)) => *yes,
        Some(Value::Number(number)) => number.as_f64().is_some_and(|number| number != 0.0 && !number.is_nan()),
        Some(Value::String(text)) => !text.is_empty(),
        Some(Value::Array(items)) => !items.is_empty(),
        Some(Value::Null) | None => false,
    }
}

/// A value, a binding read from the data, or a function result. None is JavaScript's `undefined`.
pub fn resolve_dynamic_value(value: Option<&Value>, model: &Value, ctx: &Ctx) -> Option<Value> {
    resolve_at(value, model, ctx, 0)
}

fn resolve_at(value: Option<&Value>, model: &Value, ctx: &Ctx, depth: usize) -> Option<Value> {
    if depth > 12 {
        return None;
    }
    if let Some(Value::Object(fields)) = value {
        if let Some(pointer) = fields.get("@path") {
            return pointer.as_str().and_then(|pointer| get_at(model, pointer, ctx.scope())).cloned();
        }
        if fields.contains_key("@call") {
            return evaluate_function_call(fields, model, ctx, depth + 1);
        }
    }
    value.cloned()
}

/// A dynamic value as text; anything that isn't text, a number or a boolean is "".
pub fn resolve_dynamic_string(value: Option<&Value>, model: &Value, ctx: &Ctx) -> String {
    match resolve_dynamic_value(value, model, ctx) {
        Some(Value::String(text)) => text,
        Some(found @ (Value::Number(_) | Value::Bool(_))) => js::string(&found),
        _ => String::new(),
    }
}

/// A dynamic value as a number; 0 when it isn't one.
pub fn resolve_dynamic_number(value: Option<&Value>, model: &Value, ctx: &Ctx) -> f64 {
    match resolve_dynamic_value(value, model, ctx) {
        Some(Value::Number(found)) => found.as_f64().unwrap_or(0.0),
        Some(Value::String(text)) if !js::trim(&text).is_empty() => {
            let parsed = js::parse_number(&text);
            if parsed.is_finite() { parsed } else { 0.0 }
        }
        _ => 0.0,
    }
}

/// A dynamic value as true or false (see [`coerce_bool`]).
pub fn resolve_dynamic_boolean(value: Option<&Value>, model: &Value, ctx: &Ctx) -> bool {
    coerce_bool(resolve_dynamic_value(value, model, ctx).as_ref())
}

/// A dynamic value as a list of texts: a list keeps its texts, a text is one item, the rest is none.
pub fn resolve_dynamic_string_list(value: Option<&Value>, model: &Value, ctx: &Ctx) -> Vec<String> {
    match resolve_dynamic_value(value, model, ctx) {
        Some(Value::Array(items)) => items.into_iter().filter_map(|item| item.as_str().map(str::to_owned)).collect(),
        Some(Value::String(text)) if !text.is_empty() => vec![text],
        _ => Vec::new(),
    }
}

/// `Number(value)`, where `undefined` is not a number.
fn to_number(value: Option<&Value>) -> f64 {
    value.map_or(f64::NAN, js::to_number)
}

fn truthy(value: Option<&Value>) -> bool {
    crate::util::truthy(value)
}

/// `String(value ?? "")`.
fn string_or_empty(value: Option<&Value>) -> String {
    match value {
        None | Some(Value::Null) => String::new(),
        Some(found) => js::string(found),
    }
}

/// The regex of a JavaScript pattern, written for the Rust engine that can also look around and
/// back-reference. `\d \w \s \b` and `.` mean what they mean in JavaScript. A pattern JavaScript's
/// `u` mode would refuse is none.
fn translate_pattern(pattern: &str) -> Option<String> {
    let inner_ws = &WS[1..WS.len() - 1];
    let mut out = String::with_capacity(pattern.len() * 2);
    let mut chars = pattern.chars().peekable();
    let mut in_class = false;
    // 1 right after a quantifier, 2 after its lazy `?`: another quantifier then has nothing to repeat.
    let mut quant = 0u8;
    while let Some(c) = chars.next() {
        let prior = std::mem::take(&mut quant);
        match c {
            '*' | '+' | '?' | '{' if !in_class => {
                let lazy = c == '?' && prior == 1;
                if prior != 0 && !lazy {
                    return None;
                }
                quant = if lazy { 2 } else { 1 };
                out.push(c);
            }
            '}' if !in_class => {
                quant = 1;
                out.push(c);
            }
            '\\' => {
                let next = chars.next()?;
                match next {
                    'd' => out.push_str(if in_class { "0-9" } else { "[0-9]" }),
                    'w' => out.push_str(if in_class { "0-9A-Za-z_" } else { "[0-9A-Za-z_]" }),
                    's' => out.push_str(if in_class { inner_ws } else { WS }),
                    'D' => out.push_str("[^0-9]"),
                    'W' => out.push_str("[^0-9A-Za-z_]"),
                    'S' => out.push_str(&format!("[^{inner_ws}]")),
                    'b' if in_class => out.push_str(r"\x08"),
                    'b' => out.push_str(r"(?-u:\b)"),
                    'B' if !in_class => out.push_str(r"(?-u:\B)"),
                    'n' | 'r' | 't' | 'f' | 'v' => {
                        out.push('\\');
                        out.push(next);
                    }
                    '0' => out.push_str(r"\x00"),
                    '1'..='9' if !in_class => {
                        out.push('\\');
                        out.push(next);
                    }
                    'k' if !in_class => out.push_str(r"\k"),
                    'x' => {
                        out.push_str(r"\x");
                    }
                    'u' => {
                        if chars.peek() == Some(&'{') {
                            out.push_str(r"\x");
                        } else {
                            let hex: String = (0..4).filter_map(|_| chars.next()).collect();
                            if hex.len() != 4 || !hex.bytes().all(|b| b.is_ascii_hexdigit()) {
                                return None;
                            }
                            out.push_str(&format!("\\x{{{hex}}}"));
                        }
                    }
                    'p' | 'P' => {
                        out.push('\\');
                        out.push(next);
                    }
                    '-' if in_class => out.push_str(r"\-"),
                    '^' | '$' | '\\' | '.' | '*' | '+' | '?' | '(' | ')' | '[' | ']' | '{' | '}' | '|' | '/' => {
                        if next == '/' {
                            out.push('/');
                        } else {
                            out.push('\\');
                            out.push(next);
                        }
                    }
                    _ => return None,
                }
            }
            '[' if in_class => out.push_str(r"\["),
            '[' => {
                if chars.peek() == Some(&'^') {
                    chars.next();
                    if chars.peek() == Some(&']') {
                        chars.next();
                        out.push_str("(?s:.)");
                        continue;
                    }
                    out.push_str("[^");
                } else if chars.peek() == Some(&']') {
                    chars.next();
                    out.push_str("(?!)");
                    continue;
                } else {
                    out.push('[');
                }
                in_class = true;
            }
            ']' if in_class => {
                out.push(']');
                in_class = false;
            }
            '&' | '~' if in_class => {
                out.push('\\');
                out.push(c);
            }
            '.' if !in_class => out.push_str("[^\\n\\r\\x{2028}\\x{2029}]"),
            '(' if !in_class => {
                out.push('(');
                if chars.peek() == Some(&'?') {
                    chars.next();
                    out.push('?');
                    match chars.peek() {
                        Some(':' | '=' | '!') => {}
                        Some('<') => {
                            chars.next();
                            out.push('<');
                            if !matches!(chars.peek(), Some('=' | '!')) && !chars.peek().is_some_and(|next| next.is_ascii_alphabetic() || *next == '_') {
                                return None;
                            }
                        }
                        _ => return None,
                    }
                }
            }
            other => out.push(other),
        }
    }
    Some(out)
}

/// `new RegExp(pattern, "u").test(text)`, false when the pattern is no regex.
fn js_regex_test(pattern: &str, text: &str) -> bool {
    let Some(translated) = translate_pattern(pattern) else { return false };
    fancy_regex::RegexBuilder::new(&translated).backtrack_limit(1_000_000).build().ok().and_then(|regex| regex.is_match(text).ok()).unwrap_or(false)
}

static EMAIL: LazyLock<Regex> = LazyLock::new(|| js_regex(r"^[^\s@]+@[^\s@]+\.[^\s@]+$"));
static PLACEHOLDER: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"(\\)?\$\{([^}]+)\}").expect("fixed pattern"));

/// Runs one function call of the Basic and Botkins catalogs that has no effect outside the card.
/// None is `undefined`: the name is no pure function (or a result is missing).
pub fn evaluate_function_call(call: &Map, model: &Value, ctx: &Ctx, depth: usize) -> Option<Value> {
    let no_args = Map::new();
    let args = match call.get("args") {
        Some(Value::Object(args)) => args,
        _ => &no_args,
    };
    let arg = |key: &str| resolve_at(args.get(key), model, ctx, depth + 1);
    match call.get("@call").and_then(Value::as_str)? {
        "@index" => {
            let Some(index) = ctx.item_index else { return Some(number(0.0)) };
            let offset = if args.contains_key("offset") {
                let given = arg("offset");
                if truthy(given.as_ref()) { to_number(given.as_ref()) } else { 0.0 }
            } else {
                0.0
            };
            Some(number(index + if offset.is_finite() { offset } else { 0.0 }))
        }
        "required" => {
            let value = arg("value");
            let valid = match &value {
                None | Some(Value::Null) => false,
                Some(Value::String(text)) => !js::trim(text).is_empty(),
                Some(Value::Array(items)) => !items.is_empty(),
                Some(_) => true,
            };
            Some(json!({ "valid": valid }))
        }
        "regex" => {
            let value = string_or_empty(arg("value").as_ref());
            let pattern = string_or_empty(args.get("pattern"));
            if pattern.is_empty() || js::len(&pattern) > 256 {
                return Some(json!({ "valid": false }));
            }
            Some(json!({ "valid": js_regex_test(&pattern, &value) }))
        }
        "length" => {
            let value = string_or_empty(arg("value").as_ref());
            let length = value.chars().count() as f64;
            let min_ok = args.get("min").is_none_or(|min| length >= js::to_number(min));
            let max_ok = args.get("max").is_none_or(|max| length <= js::to_number(max));
            Some(json!({ "valid": min_ok && max_ok }))
        }
        "numeric" => {
            let value = to_number(arg("value").as_ref());
            if !value.is_finite() {
                return Some(json!({ "valid": false }));
            }
            let min_ok = args.get("min").is_none_or(|min| value >= js::to_number(min));
            let max_ok = args.get("max").is_none_or(|max| value <= js::to_number(max));
            Some(json!({ "valid": min_ok && max_ok }))
        }
        "email" => {
            let value = string_or_empty(arg("value").as_ref());
            Some(json!({ "valid": EMAIL.is_match(js::trim(&value)) }))
        }
        "formatString" => {
            let template = string_or_empty(arg("value").as_ref());
            let replaced = PLACEHOLDER.replace_all(&template, |found: &regex::Captures| {
                let expression = &found[2];
                if found.get(1).is_some() {
                    return format!("${{{expression}}}");
                }
                let trimmed = js::trim(expression);
                if trimmed == "now()" {
                    return bk_base::time::iso(bk_base::now_ms());
                }
                get_at(model, trimmed, ctx.scope()).filter(|value| !value.is_null()).map(js::string).unwrap_or_default()
            });
            Some(Value::String(replaced.into_owned()))
        }
        "formatNumber" => {
            let value = to_number(arg("value").as_ref());
            if !value.is_finite() {
                return Some(Value::String(String::new()));
            }
            let decimals = args.contains_key("decimals").then(|| to_number(arg("decimals").as_ref()));
            let grouping = if args.contains_key("grouping") { coerce_bool(arg("grouping").as_ref()) } else { true };
            Some(Value::String(format::format_decimal(value, decimals, grouping)))
        }
        "formatCurrency" => {
            let value = to_number(arg("value").as_ref());
            let given = arg("currency");
            let currency = if truthy(given.as_ref()) { js::string(given.as_ref().unwrap_or(&Value::Null)) } else { "USD".to_owned() }.to_uppercase();
            if !value.is_finite() {
                return Some(Value::String(String::new()));
            }
            let decimals = args.contains_key("decimals").then(|| to_number(arg("decimals").as_ref()));
            let grouping = if args.contains_key("grouping") { coerce_bool(arg("grouping").as_ref()) } else { true };
            Some(Value::String(format::format_currency(value, &currency, decimals, grouping)))
        }
        "formatDate" => {
            let raw = arg("value");
            let pattern = string_or_empty(arg("format").as_ref());
            Some(Value::String(format::format_date(raw.as_ref(), &pattern)))
        }
        "pluralize" => {
            let given = arg("value");
            let count = if matches!(given, None | Some(Value::Null)) { 0.0 } else { to_number(given.as_ref()) };
            let key = if count == 0.0 && args.contains_key("zero") {
                "zero"
            } else if count == 1.0 && args.contains_key("one") {
                "one"
            } else if count == 2.0 && args.contains_key("two") {
                "two"
            } else {
                "other"
            };
            let chosen = arg(key).filter(|value| !value.is_null()).or_else(|| arg("other").filter(|value| !value.is_null()));
            Some(Value::String(chosen.map(|value| js::string(&value)).unwrap_or_default()))
        }
        "and" => Some(Value::Bool(
            args.get("values")
                .and_then(Value::as_array)
                .is_none_or(|list| list.iter().all(|item| coerce_bool(resolve_at(Some(item), model, ctx, depth + 1).as_ref()))),
        )),
        "or" => Some(Value::Bool(
            args.get("values")
                .and_then(Value::as_array)
                .is_some_and(|list| list.iter().any(|item| coerce_bool(resolve_at(Some(item), model, ctx, depth + 1).as_ref()))),
        )),
        "not" => Some(Value::Bool(!coerce_bool(arg("value").as_ref()))),
        "getThemeMode" => Some(Value::String(if ctx.theme_mode.as_deref() == Some("dark") { "dark" } else { "light" }.to_owned())),
        _ => None,
    }
}
