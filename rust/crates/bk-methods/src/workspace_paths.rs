//! A chat's workspace files ("workspace-files-v1"): what the link checks of the three owner calls
//! (`workspaceFileArgs` of `workspace-paths.mjs`). The app on the computer lists and finds, and checks
//! each path again.

use std::sync::LazyLock;

use bk_base::{Map, Result, Value};
use regex::Regex;

use crate::access::{A, arg, g, has, len, obj, refusal, text, whole};
use crate::checks::{clean_chat, climbs, re};
use crate::methods::WORKSPACE_FILE_METHODS;

const MAX_PATH: usize = 4096;
const MAX_LIST_ENTRIES: f64 = 2000.0;
const MAX_FIND_RESULTS: f64 = 200.0;
const MAX_FIND_QUERY: usize = 200;
static ABSOLUTE_START: LazyLock<Regex> = LazyLock::new(|| re(r"^(/|[A-Za-z]:[\\/])"));

/// A folder's path as the link carries it: whole, from the top of a disk ("/…", or "C:\…" on Windows), at most
/// 4,096 characters, with no ".." step, no NUL and no line break. Not a network share and not "~".
pub fn clean_absolute(value: A) -> bool {
    text(value).is_some_and(|path| {
        let share = path.starts_with("\\\\") || path.starts_with("//");
        let broken = path.is_empty() || len(path) > MAX_PATH || path.chars().any(|c| matches!(c, '\0' | '\r' | '\n'));
        !broken && !share && !climbs(path) && ABSOLUTE_START.is_match(path)
    })
}

/// The arguments of one of the calls, cut to their shape, or nothing for another call.
pub fn workspace_file_args(method: &str, args: &[Value]) -> Result<Option<Vec<Value>>> {
    if !WORKSPACE_FILE_METHODS.contains(&method) {
        return Ok(None);
    }
    if method == "files.places" {
        if !clean_chat(arg(args, 0)) {
            return Err(refusal("Choose a chat."));
        }
        return Ok(Some(vec![args[0].clone()]));
    }
    let input = arg(args, 0).filter(|input| input.is_object());
    if !input.is_some_and(|input| clean_chat(g(Some(input), "chatId"))) {
        return Err(refusal("Choose a chat."));
    }
    let input = input.unwrap_or(&Value::Null);
    let path = g(Some(input), "path").filter(|path| !path.is_null() && path.as_str() != Some(""));
    let chat_id = input["chatId"].clone();
    if method == "files.list" {
        let sorry = || refusal("That folder can't be shown.");
        if path.is_some() && !clean_absolute(path) {
            return Err(sorry());
        }
        let count = |key: &str, low: f64, high: f64| !has(Some(input), key) || whole(g(Some(input), key), low, high);
        let prefetch = g(Some(input), "prefetch");
        if !count("offset", 0.0, 10_000_000.0) || !count("limit", 1.0, MAX_LIST_ENTRIES) || prefetch.is_some_and(|prefetch| !prefetch.is_boolean()) {
            return Err(sorry());
        }
        let after = g(Some(input), "after");
        let after_ok = after.is_none_or(|after| {
            after.is_object()
                && matches!(text(g(Some(after), "kind")), Some("file" | "folder"))
                && text(g(Some(after), "name")).is_some_and(|name| !name.is_empty() && len(name) <= 1024 && !name.contains(['\0', '/']))
        });
        if !after_ok {
            return Err(sorry());
        }
        let mut out = Map::new();
        out.insert("chatId".into(), chat_id);
        if let Some(path) = path {
            out.insert("path".into(), path.clone());
        }
        if let Some(after) = after {
            out.insert("after".into(), obj([("kind", after["kind"].clone()), ("name", after["name"].clone())]));
        }
        for key in ["offset", "limit"] {
            if let Some(value) = g(Some(input), key) {
                out.insert(key.into(), value.clone());
            }
        }
        if prefetch == Some(&Value::Bool(true)) {
            out.insert("prefetch".into(), Value::Bool(true));
        }
        return Ok(Some(vec![Value::Object(out)]));
    }
    let Some(query) = text(g(Some(input), "query")).filter(|query| !bk_base::js::trim(query).is_empty()) else {
        return Err(refusal("Type something to find."));
    };
    let limit = g(Some(input), "limit");
    if (path.is_some() && !clean_absolute(path))
        || len(query) > MAX_FIND_QUERY
        || query.contains('\0')
        || (limit.is_some() && !whole(limit, 1.0, MAX_FIND_RESULTS))
    {
        return Err(refusal("That folder can't be searched."));
    }
    let mut out = Map::new();
    out.insert("chatId".into(), chat_id);
    if let Some(path) = path {
        out.insert("path".into(), path.clone());
    }
    out.insert("query".into(), Value::String(query.to_owned()));
    if let Some(limit) = limit {
        out.insert("limit".into(), limit.clone());
    }
    Ok(Some(vec![Value::Object(out)]))
}
