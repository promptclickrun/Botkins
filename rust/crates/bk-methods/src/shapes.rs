//! Small closed shapes that more than one place checks: a to-do of the inbox, the mentions of a message
//! and a home screen widget's icon and options. They follow `inboxTodoRequest`, `cleanMentions`,
//! `widgetIcon` and `widgetOptions` in `mobile/link-host/methods.mjs`.

use std::collections::HashSet;
use std::sync::LazyLock;

use bk_base::{Map, Result, Value, js};
use regex::Regex;

use crate::access::{A, MAX_SAFE, boolean, g, has, len, number, obj, plain, refusal, s, text, whole};
use crate::checks::{clean, climbs, in_wiki, only, re, within};

/// How many mentions one message keeps.
pub const MAX_MENTIONS: usize = 12;

static TODO_ID: LazyLock<Regex> = LazyLock::new(|| re(r"^[a-zA-Z0-9_-]{16,80}$"));
static ICON_NAME: LazyLock<Regex> = LazyLock::new(|| re(r"^[a-z0-9]+(?:-[a-z0-9]+)*$"));
static ICON_COLOR: LazyLock<Regex> = LazyLock::new(|| re(r"(?i)^#[0-9a-f]{6}$"));

/// The same closed shape on Link, the host and local IPC. No person, host, task options or task id
/// comes from the caller. A draft id survives retries. The request is returned as it came.
pub fn inbox_todo_request(input: A) -> Result<Value> {
    let invalid = || refusal("Invalid to-do. Check the title and access choices.");
    let Some(input) = input.filter(|input| input.is_object()) else { return Err(invalid()) };
    if g(Some(input), "op").and_then(Value::as_str) == Some("list") && only(input, &["op"]) {
        return Ok(input.clone());
    }
    let id = g(Some(input), "id");
    let revision = g(Some(input), "revision");
    if !clean(id) || !text(id).is_some_and(|id| TODO_ID.is_match(id)) || !whole(revision, 0.0, MAX_SAFE - 1.0) {
        return Err(invalid());
    }
    let op = g(Some(input), "op").and_then(Value::as_str);
    if op == Some("complete")
        && number(revision).is_some_and(|revision| revision > 0.0)
        && only(input, &["op", "id", "revision", "done"])
        && boolean(g(Some(input), "done")).is_some()
    {
        return Ok(input.clone());
    }
    let (title, shared, remind, assign) = (g(Some(input), "title"), g(Some(input), "sharedWith"), g(Some(input), "remindAt"), g(Some(input), "assignTo"));
    let mut keys = vec!["op", "id", "revision"];
    if assign.is_some() {
        keys.push("assignTo");
    }
    keys.extend(["title", "sharedWith", "remindAt"]);
    let people = shared.and_then(Value::as_array);
    let title_fine = clean(title)
        && text(title).is_some_and(|title| !js::trim(title).is_empty() && len(title) <= 120 && !title.chars().any(|c| c <= '\u{1f}' || c == '\u{7f}'));
    let shared_fine = people.is_some_and(|people| {
        people.len() <= 64
            && people.iter().all(|person| clean(Some(person)))
            && people.iter().filter_map(Value::as_str).collect::<HashSet<_>>().len() == people.len()
    });
    let remind_fine = remind == Some(&Value::Null) || whole(remind, 1.0, 8_640_000_000_000_000.0);
    let assign_fine = assign.is_none() || (clean(assign) && people.is_some_and(Vec::is_empty));
    if op != Some("save") || !only(input, &keys) || !title_fine || !shared_fine || !remind_fine || !assign_fine {
        return Err(invalid());
    }
    Ok(input.clone())
}

/// The mentions of a message that have exactly the shape the composer sends; anything else is dropped.
pub fn clean_mentions(mentions: A) -> Vec<Value> {
    let mut kept = Vec::new();
    for item in mentions.and_then(Value::as_array).into_iter().flatten() {
        if kept.len() >= MAX_MENTIONS {
            break;
        }
        if !item.is_object() {
            continue;
        }
        let kind = g(Some(item), "kind").and_then(Value::as_str);
        if matches!(kind, Some("project" | "board" | "task")) && only(item, &["kind", "id"]) && clean(g(Some(item), "id")) {
            kept.push(obj([("kind", s(kind.unwrap_or_default())), ("id", g(Some(item), "id").cloned().unwrap_or(Value::Null))]));
        } else if matches!(kind, Some("file" | "wiki")) && only(item, &["kind", "path"]) && clean(g(Some(item), "path")) {
            let path = text(g(Some(item), "path")).unwrap_or_default();
            if if kind == Some("wiki") { in_wiki(path) } else { !climbs(path) } {
                kept.push(obj([("kind", s(kind.unwrap_or_default())), ("path", s(path))]));
            }
        }
    }
    kept
}

const ICON_KEYS: [&str; 5] = ["name", "weight", "position", "color", "size"];

/// A widget's icon: a Phosphor icon's name and how it is drawn, or null for none.
pub fn widget_icon(value: A) -> Result<Value> {
    if value == Some(&Value::Null) {
        return Ok(Value::Null);
    }
    let in_list = |key: &str, list: &[&str]| g(value, key).is_none_or(|item| item.as_str().is_some_and(|item| list.contains(&item)));
    let fine = plain(value)
        && value.is_some_and(|value| within(value, &ICON_KEYS))
        && clean(g(value, "name"))
        && text(g(value, "name")).is_some_and(|name| len(name) <= 64 && ICON_NAME.is_match(name))
        && in_list("weight", &["thin", "light", "regular", "bold", "fill", "duotone"])
        && in_list("position", &["left", "right", "ring"])
        && g(value, "color").is_none_or(|color| clean(Some(color)) && color.as_str().is_some_and(|color| ICON_COLOR.is_match(color)))
        && g(value, "size").is_none_or(|size| whole(Some(size), 12.0, 96.0));
    if !fine {
        return Err(refusal("Choose a valid Phosphor icon name, weight, position, size and color."));
    }
    let kept: Map = ICON_KEYS.iter().filter_map(|key| g(value, key).map(|item| ((*key).to_owned(), item.clone()))).collect();
    Ok(Value::Object(kept))
}

/// A widget's options, or a request to remove it, against the revision of the preview the person looked at.
pub fn widget_options(request: A) -> Result<Value> {
    let revision = g(request, "revision");
    if !plain(request) || !crate::access::is_safe_integer(revision) || number(revision).is_some_and(|revision| revision < 0.0) {
        return Err(refusal("Reopen the latest widget preview."));
    }
    let count = request.and_then(Value::as_object).map_or(0, Map::len);
    if g(request, "remove") == Some(&Value::Bool(true)) && count == 2 && number(revision).is_some_and(|revision| revision > 0.0) {
        return Ok(obj([("remove", Value::Bool(true)), ("revision", revision.cloned().unwrap_or(Value::Null))]));
    }
    let with_icon = has(request, "icon");
    let title = g(request, "title");
    let one_of = |key: &str, list: &[&str]| text(g(request, key)).is_some_and(|item| list.contains(&item));
    let every = g(request, "everyMinutes").and_then(Value::as_f64).filter(|_| g(request, "everyMinutes").is_some_and(Value::is_number));
    let fine = count == if with_icon { 8 } else { 7 }
        && clean(title)
        && text(title).is_some_and(|title| !js::trim(title).is_empty() && len(title) <= 60 && !title.contains(['\r', '\n']))
        && one_of("size", &["small", "medium", "large", "extraLarge", "tall"])
        && one_of("style", &["coast", "ink", "meadow", "lilac"])
        && g(request, "showNotes").is_some_and(Value::is_boolean)
        && g(request, "showJoin").is_some_and(Value::is_boolean)
        && every.is_some_and(|every| [0.0, 30.0, 60.0, 180.0, 360.0, 1440.0].contains(&every));
    if !fine {
        return Err(refusal("Choose valid widget settings."));
    }
    let mut out = Map::new();
    out.insert("title".into(), s(js::trim(text(title).unwrap_or_default())));
    for key in ["size", "style", "showNotes", "showJoin", "everyMinutes", "revision"] {
        out.insert(key.into(), g(request, key).cloned().unwrap_or(Value::Null));
    }
    if with_icon {
        out.insert("icon".into(), widget_icon(g(request, "icon"))?);
    }
    Ok(Value::Object(out))
}
