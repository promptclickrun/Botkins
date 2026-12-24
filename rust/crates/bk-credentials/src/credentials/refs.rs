//! The references a call may carry in place of a secret, and the places it may carry them:
//! `{ "$credential": id }`, with `field` for a card's fields and `prefix` for a scheme word such as
//! "Bearer " (`places`, `isRef` and `filled` of `credentials.mjs`).

use bk_base::{Json, Value};

use crate::util::js_keys;

pub(super) const NOT_THERE: &str = "A credential can't be used there.";
pub(super) const MAX_DEPTH: usize = 64;

/// One step into a call's arguments.
#[derive(Clone, Debug)]
pub(super) enum Step {
    Index(usize),
    Key(String),
}

pub(super) type Path = Vec<Step>;

/// Whether the value says it is a reference, shaped right or not.
pub(super) fn claims_ref(value: &Value) -> bool {
    value.as_object().is_some_and(|fields| fields.contains_key("$credential"))
}

fn valid_prefix(text: &str) -> bool {
    let Some(word) = text.strip_suffix(' ') else { return false };
    let mut chars = word.chars();
    chars.next().is_some_and(|first| first.is_ascii_alphabetic()) && word.len() <= 20 && chars.all(|c| c.is_ascii_alphanumeric() || c == '-')
}

fn valid_field(text: &str) -> bool {
    let mut chars = text.chars();
    chars.next().is_some_and(|first| first.is_ascii_alphabetic()) && text.len() <= 32 && chars.all(|c| c.is_ascii_alphanumeric() || c == '_')
}

/// A reference that is shaped right.
pub(super) fn is_ref(value: &Value) -> bool {
    let Some(fields) = value.as_object() else { return false };
    if !fields.get("$credential").is_some_and(Value::is_string) {
        return false;
    }
    if fields.keys().any(|key| key != "$credential" && key != "prefix" && key != "field") {
        return false;
    }
    if fields.get("prefix").is_some_and(|prefix| !prefix.as_str().is_some_and(valid_prefix)) {
        return false;
    }
    fields.get("field").is_none_or(|field| field.as_str().is_some_and(valid_field))
}

/// The value as the call gets it. A prefix isn't repeated when the saved value already starts with that scheme.
pub(super) fn filled(prefix: Option<&str>, value: &str) -> String {
    match prefix {
        Some(prefix) if !value.to_lowercase().starts_with(&prefix.to_lowercase()) => format!("{prefix}{value}"),
        _ => value.to_owned(),
    }
}

fn arg(args: &Value, index: usize) -> &Value {
    static NULL: Value = Value::Null;
    args.as_array().and_then(|list| list.get(index)).unwrap_or(&NULL)
}

/// Where a call may carry a reference, as the path into its arguments and whether a prefix is
/// honored there. These are the only places, and each takes a value one level down at most:
///
/// - `respond`: the answer's `value`, and the values directly in its `content`
/// - `saveMcpServer`: the values directly in `env` and `headers` (a prefix too), and `oauth.clientSecret`
/// - `connectProviderService`: the `key` (a prefix too)
/// - `providerUseToken`, `link.voice.key`: the token or key itself (the second argument)
/// - `plugins.configure`: each value; `plugins.install`: each value of its `config`
pub(super) fn places(method: &str, args: &Value) -> Vec<(Path, bool)> {
    let mut found = Vec::new();
    let mut each = |path: Path, object: &Value, prefix: bool| {
        if let Some(fields) = object.as_object() {
            for key in js_keys(fields).into_iter().filter(|key| *key != "__proto__") {
                let mut path = path.clone();
                path.push(Step::Key(key.clone()));
                found.push((path, prefix));
            }
        }
    };
    let key = |text: &str| Step::Key(text.to_owned());
    match method {
        "respond" if arg(args, 1).is_object() => {
            each(vec![Step::Index(1), key("content")], arg(args, 1).at("content"), false);
            found.insert(0, (vec![Step::Index(1), key("value")], false));
        }
        "saveMcpServer" if arg(args, 0).is_object() => {
            let first = arg(args, 0);
            each(vec![Step::Index(0), key("env")], first.at("env"), false);
            each(vec![Step::Index(0), key("headers")], first.at("headers"), true);
            if first.at("oauth").is_object() {
                found.push((vec![Step::Index(0), key("oauth"), key("clientSecret")], false));
            }
        }
        "connectProviderService" if arg(args, 2).is_object() => found.push((vec![Step::Index(2), key("key")], true)),
        "link.voice.key" | "providerUseToken" => found.push((vec![Step::Index(1)], false)),
        // A plugin's settings (docs/plugins.md): each value of "plugins.configure", and of "plugins.install"'s `config`.
        "plugins.configure" => each(vec![Step::Index(1)], arg(args, 1), false),
        "plugins.install" if arg(args, 1).is_object() => each(vec![Step::Index(1), key("config")], arg(args, 1).at("config"), false),
        _ => {}
    }
    found
}

/// What is at the path, or nothing when the path leads nowhere.
pub(super) fn at<'a>(root: &'a Value, path: &[Step]) -> Option<&'a Value> {
    path.iter().try_fold(root, |value, step| match (step, value) {
        (Step::Index(index), Value::Array(list)) => list.get(*index),
        (Step::Key(key), Value::Object(fields)) => fields.get(key),
        _ => None,
    })
}

/// Puts `value` where the path leads, if it leads anywhere.
pub(super) fn put_at(root: &mut Value, path: &[Step], value: Value) {
    let Some((last, parents)) = path.split_last() else { return };
    let mut at = root;
    for step in parents {
        let next = match (step, at) {
            (Step::Index(index), Value::Array(list)) => list.get_mut(*index),
            (Step::Key(key), Value::Object(fields)) => fields.get_mut(key),
            _ => None,
        };
        let Some(next) = next else { return };
        at = next;
    }
    match (last, at) {
        (Step::Index(index), Value::Array(list)) => {
            if let Some(slot) = list.get_mut(*index) {
                *slot = value;
            }
        }
        (Step::Key(key), Value::Object(fields)) => {
            fields.insert(key.clone(), value);
        }
        _ => {}
    }
}
