//! The calls that stand in for a file or folder dialog: a file goes out and comes in as text, and a
//! folder is chosen from names. The computer decides what each may read; this checks the shape.

use std::sync::LazyLock;

use bk_base::{Map, Result, Value, js};
use regex::Regex;

use crate::access::{A, arg, g, has, is_integer, len, nullish, number, obj, refusal, s, text, whole, yes};
use crate::checks::{artifact_ref, clean, folder_path, in_wiki, re};
use crate::methods::{MAX_ARTIFACT_CHUNK, MAX_FILE_TEXT, MAX_MARKDOWN_BYTES, MAX_RESOLVE_PATHS};
use crate::names::safe_name;
use crate::plugins::plugin_bots;
use crate::usage::{export_harness, usage_id, usage_options, usage_range};

const MAX_WIKI_PATHS: usize = 2000;
const MAX_DAYS: f64 = 3660.0;
const MAX_THUMBNAIL: f64 = 512.0;
const WIKI_FORMATS: [&str; 3] = ["zip", "html", "pdf"];
const WIKI_SCOPES: [&str; 3] = ["all", "project", "page"];
const ARTIFACT_KINDS: [&str; 2] = ["files", "media"];
static TIME_ZONE: LazyLock<Regex> = LazyLock::new(|| re(r"^[A-Za-z0-9_+\-/]{1,64}$"));

/// `object.key` of an object, with `undefined` for anything else.
fn field<'a>(object: A<'a>, key: &str) -> A<'a> {
    g(object, key)
}

/// The plain object an argument is, or an empty one.
fn plain_or_empty(value: A) -> Value {
    value.filter(|value| value.is_object()).cloned().unwrap_or_else(|| Value::Object(Map::new()))
}

/// Puts `key` when the field is there (it is not `undefined`), whatever it holds.
fn put_if_present(out: &mut Map, object: A, key: &str) {
    if let Some(value) = field(object, key) {
        out.insert(key.to_owned(), value.clone());
    }
}

/// The box a device draws a page in (`pageScreenArg` of the JavaScript), checked and cut to its shape.
fn put_screen(out: &mut Map, options: A) -> Result<()> {
    if !has(options, "screen") {
        return Ok(());
    }
    let screen = field(options, "screen");
    let top = field(screen, "top").filter(|top| !top.is_null()).cloned().unwrap_or_else(|| Value::from(0));
    let label = text(field(screen, "label")).filter(|label| len(label) <= 40);
    let (width, height) = (field(screen, "width"), field(screen, "height"));
    let Some(label) = label.filter(|_| whole(width, 200.0, 4000.0) && whole(height, 200.0, 4000.0) && whole(Some(&top), 0.0, 400.0)) else {
        return Err(refusal("That screen isn't one a page can be shown on."));
    };
    let kept = obj([("label", s(label)), ("width", width.cloned().unwrap_or(Value::Null)), ("height", height.cloned().unwrap_or(Value::Null)), ("top", top)]);
    out.insert("screen".into(), kept);
    Ok(())
}

/// The arguments of a call that stands in for a file or folder dialog, or nothing when `method` is not one.
pub fn file_args(method: &str, args: &[Value]) -> Result<Option<Vec<Value>>> {
    let first = arg(args, 0);
    let object_value = plain_or_empty(first);
    let object = Some(&object_value);
    Ok(Some(match method {
        "importTemplateText" => {
            let Some(file) = text(field(object, "text")).filter(|file| !js::trim(file).is_empty()) else { return Err(refusal("That file is empty.")) };
            if len(file) > MAX_FILE_TEXT {
                return Err(refusal("That file is too big to import (2 MB at most)."));
            }
            let name = text(field(object, "name")).map(safe_name).unwrap_or_default();
            let mut out = Map::new();
            if !name.is_empty() {
                out.insert("name".into(), s(&name));
            }
            out.insert("text".into(), s(file));
            vec![Value::Object(out)]
        }
        "exportTemplateText" => {
            if clean(field(object, "templateId")) {
                vec![obj([("templateId", object_value["templateId"].clone())])]
            } else if clean(field(object, "botId")) {
                vec![obj([("botId", object_value["botId"].clone())])]
            } else {
                return Err(refusal("Choose a bot or a template to export."));
            }
        }
        "exportChatText" => {
            // A chat's transcript ("chat-export-v1"): the computer lays the file out and checks the rest.
            if !clean(first) {
                return Err(refusal("Choose a chat to export."));
            }
            let options_value = plain_or_empty(arg(args, 1));
            let options = Some(&options_value);
            let format = field(options, "format").filter(|format| !format.is_null());
            if !matches!(format.map_or(Some("md"), Value::as_str), Some("md" | "txt" | "csv")) {
                return Err(refusal("Choose a format: md, txt or csv."));
            }
            let fork = field(options, "fork");
            if !nullish(fork) && !clean(fork) {
                return Err(refusal("Choose a fork by its id or its name."));
            }
            let zone = field(options, "timeZone");
            if !nullish(zone) && !text(zone).is_some_and(|zone| TIME_ZONE.is_match(zone)) {
                return Err(refusal("That time zone is unknown."));
            }
            let mut out = Map::new();
            out.insert("format".into(), format.cloned().unwrap_or_else(|| s("md")));
            if let Some(fork) = fork.filter(|fork| fork.is_string()) {
                out.insert("fork".into(), fork.clone());
            }
            if yes(field(options, "includeTools")) {
                out.insert("includeTools".into(), Value::Bool(true));
            }
            if let Some(zone) = zone.filter(|zone| zone.is_string()) {
                out.insert("timeZone".into(), zone.clone());
            }
            vec![args[0].clone(), Value::Object(out)]
        }
        "exportUsageText" => {
            if !is_integer(first) || !whole(first, 1.0, MAX_DAYS) {
                return Err(refusal("Choose a range to export."));
            }
            match usage_options(arg(args, 1))? {
                Some(options) => vec![args[0].clone(), options],
                None => vec![args[0].clone()],
            }
        }
        "exportUsageFile" => {
            // The Usage screen's export ("usage-export-v1"): the computer checks the rest.
            const KEYS: [&str; 9] = ["days", "harness", "botId", "range", "tab", "scope", "format", "orientation", "dark"];
            let map = object_value.as_object().cloned().unwrap_or_default();
            if map.is_empty() || map.keys().any(|key| !KEYS.contains(&key.as_str())) {
                return Err(refusal("Choose what to export."));
            }
            let days_ok = number(field(object, "days")).is_some_and(|days| [1.0, 7.0, 30.0, 90.0].contains(&days));
            let tab_ok = text(field(object, "tab")).is_some_and(|tab| len(tab) <= 20);
            if !days_ok
                || !matches!(text(field(object, "scope")), Some("view" | "full"))
                || !matches!(text(field(object, "format")), Some("csv" | "png" | "html"))
                || !tab_ok
            {
                return Err(refusal("Choose what to export."));
            }
            if has(object, "orientation") && !matches!(text(field(object, "orientation")), Some("portrait" | "landscape")) {
                return Err(refusal("Choose portrait or landscape."));
            }
            let harness = export_harness(field(object, "harness"))?;
            let bot = field(object, "botId");
            let mut bot_id = None;
            if !nullish(bot) && text(bot) != Some("") {
                if text(bot).is_none() || !usage_id(bot) {
                    return Err(refusal("Choose a bot."));
                }
                bot_id = text(bot);
            }
            let range = usage_range(object)?;
            let mut out = Map::new();
            for key in ["days", "tab", "scope", "format"] {
                out.insert(key.into(), object_value[key].clone());
            }
            if let Some(harness) = harness {
                out.insert("harness".into(), s(&harness));
            }
            if let Some(bot) = bot_id {
                out.insert("botId".into(), s(bot));
            }
            if let Some(range) = range {
                out.insert("range".into(), range);
            }
            if let Some(orientation) = field(object, "orientation").filter(|orientation| bk_base::json::truthy(orientation)) {
                out.insert("orientation".into(), orientation.clone());
            }
            if yes(field(object, "dark")) {
                out.insert("dark".into(), Value::Bool(true));
            }
            vec![Value::Object(out)]
        }
        "exportWikiFile" => {
            if !text(field(object, "format")).is_some_and(|format| WIKI_FORMATS.contains(&format)) {
                return Err(refusal("Choose a format to export."));
            }
            let paths = field(object, "paths").and_then(Value::as_array).cloned().unwrap_or_default();
            if paths.len() > MAX_WIKI_PATHS || !paths.iter().all(|path| clean(Some(path)) && in_wiki(path.as_str().unwrap_or_default())) {
                return Err(refusal("Those pages can't be exported."));
            }
            // A phone never brings the document itself (`html`): the computer lays it out from the pages.
            let mut out = Map::new();
            out.insert("format".into(), object_value["format"].clone());
            out.insert("paths".into(), Value::Array(paths));
            if let Some(title) = text(field(object, "title")) {
                out.insert("title".into(), s(js::head(title, 200)));
            }
            if yes(field(object, "everything")) {
                out.insert("everything".into(), Value::Bool(true));
            }
            vec![Value::Object(out)]
        }
        "wikiExportPlan" => {
            let path = field(object, "path");
            let path_ok = path.is_none() || (clean(path) && in_wiki(text(path).unwrap_or_default()));
            if !text(field(object, "scope")).is_some_and(|scope| WIKI_SCOPES.contains(&scope)) || !path_ok {
                return Err(refusal("Those pages can't be exported."));
            }
            let mut out = Map::new();
            out.insert("scope".into(), object_value["scope"].clone());
            put_if_present(&mut out, object, "path");
            vec![Value::Object(out)]
        }
        "artifacts.list" => {
            if !clean(field(object, "botId")) {
                return Err(refusal("Choose a bot."));
            }
            for name in ["chatId", "folder", "cursor"] {
                if has(object, name) && !clean(field(object, name)) {
                    return Err(refusal("That list can't be shown."));
                }
            }
            if has(object, "kind") && !text(field(object, "kind")).is_some_and(|kind| ARTIFACT_KINDS.contains(&kind)) {
                return Err(refusal("That list can't be shown."));
            }
            let mut out = Map::new();
            out.insert("botId".into(), object_value["botId"].clone());
            for key in ["chatId", "kind", "folder", "cursor"] {
                put_if_present(&mut out, object, key);
            }
            vec![Value::Object(out)]
        }
        "artifacts.read" => {
            if !artifact_ref(first) {
                return Err(refusal("That file can't be opened."));
            }
            let options_value = plain_or_empty(arg(args, 1));
            let options = Some(&options_value);
            if has(options, "offset") && !whole(field(options, "offset"), 0.0, crate::access::MAX_SAFE) {
                return Err(refusal("That file can't be opened."));
            }
            if has(options, "length") && !whole(field(options, "length"), 1.0, MAX_ARTIFACT_CHUNK) {
                return Err(refusal("That file can't be opened."));
            }
            // "page-preview-v1": a page's list of versions, a part of one of them, and the screen it is shown on.
            if field(options, "versions").and_then(Value::as_bool) == Some(true) {
                return Ok(Some(vec![args[0].clone(), obj([("versions", Value::Bool(true))])]));
            }
            if has(options, "at") && !whole(field(options, "at"), 1.0, crate::access::MAX_SAFE) {
                return Err(refusal("That version isn't kept any more."));
            }
            let mut out = Map::new();
            for key in ["offset", "length", "at"] {
                put_if_present(&mut out, options, key);
            }
            put_screen(&mut out, options)?;
            vec![args[0].clone(), Value::Object(out)]
        }
        "artifacts.saveMarkdown" => {
            let options = arg(args, 1);
            let markdown = text(field(options, "markdown")).filter(|markdown| !markdown.contains('\0'));
            let Some(markdown) = markdown.filter(|_| args.len() == 2 && artifact_ref(first) && clean(field(options, "version"))) else {
                return Err(refusal("Choose a Markdown file and its current version."));
            };
            if len(markdown) > MAX_MARKDOWN_BYTES || markdown.len() > MAX_MARKDOWN_BYTES {
                return Err(refusal("Markdown files must fit in 2 MB."));
            }
            vec![args[0].clone(), obj([("version", field(options, "version").cloned().unwrap_or(Value::Null)), ("markdown", s(markdown))])]
        }
        "artifacts.thumbnail" => {
            if !artifact_ref(first) {
                return Err(refusal("That file can't be opened."));
            }
            let options_value = plain_or_empty(arg(args, 1));
            let options = Some(&options_value);
            if has(options, "size") && !whole(field(options, "size"), 16.0, MAX_THUMBNAIL) {
                return Err(refusal("That picture can't be shown at that size."));
            }
            let mut out = Map::new();
            put_if_present(&mut out, options, "size");
            put_screen(&mut out, options)?;
            vec![args[0].clone(), Value::Object(out)]
        }
        "artifacts.resolve" => {
            let paths = field(object, "paths").and_then(Value::as_array);
            let fine = clean(field(object, "chatId"))
                && paths.is_some_and(|paths| !paths.is_empty() && paths.len() <= MAX_RESOLVE_PATHS && paths.iter().all(|path| artifact_ref(Some(path))));
            if !fine {
                return Err(refusal("Those paths can't be looked up."));
            }
            vec![obj([("chatId", object_value["chatId"].clone()), ("paths", object_value["paths"].clone())])]
        }
        "listFolders" => {
            if nullish(first) {
                return Ok(Some(Vec::new()));
            }
            if !folder_path(first) {
                return Err(refusal("That folder can't be shown."));
            }
            vec![args[0].clone()]
        }
        "addProjectFolder" | "addSkillFolderAt" => {
            if !folder_path(first) {
                return Err(refusal("Choose a folder."));
            }
            if method == "addSkillFolderAt" && has(arg(args, 1), "bots") {
                return Ok(Some(vec![args[0].clone(), obj([("bots", plugin_bots(field(arg(args, 1), "bots"))?)])]));
            }
            vec![args[0].clone()]
        }
        _ => return Ok(None),
    }))
}

#[cfg(test)]
mod tests {
    use bk_base::json;

    use super::*;

    #[test]
    fn a_devices_page_options_are_checked_and_cut_as_the_javascript_does() {
        let screen = json!({"label": "iPhone", "width": 393, "height": 818, "top": 111, "more": "x"});
        let cut = json!({"label": "iPhone", "width": 393, "height": 818, "top": 111});
        let asked = |method: &str, options: Value| file_args(method, &[json!("a"), options]).map(|args| args.expect("a file call")[1].clone());
        assert_eq!(asked("artifacts.read", json!({"versions": true, "screen": screen, "more": 1})).unwrap(), json!({"versions": true}));
        assert_eq!(asked("artifacts.read", json!({"versions": "yes", "screen": screen})).unwrap(), json!({"screen": cut}));
        assert_eq!(asked("artifacts.read", json!({"at": 2, "offset": 0, "length": 10})).unwrap(), json!({"offset": 0, "length": 10, "at": 2}));
        assert_eq!(asked("artifacts.thumbnail", json!({"size": 160, "screen": screen})).unwrap(), json!({"size": 160, "screen": cut}));
        assert_eq!(asked("artifacts.thumbnail", json!({})).unwrap(), json!({}));
        assert!(asked("artifacts.read", json!({"at": 0})).is_err());
        assert!(asked("artifacts.read", json!({"screen": {"label": "x", "width": 1, "height": 818}})).is_err());
        assert!(asked("artifacts.thumbnail", json!({"screen": null})).is_err());
    }
}
