//! Replays what the JavaScript answered (`tests/golden/*.json`, made by `tests/generate.mjs`) and checks
//! the Rust crate gives the same value, with its keys in the same order, or the same refusal.

use std::{
    path::{Path, PathBuf},
    sync::Arc,
};

use bk_base::{Json, Value, json, time::with_now};
use bk_core::{Headless, Opening, Workspace};
use bk_state::{Bot, Chat, Docs};
use bk_wiki::{
    calls::{ProjectPages, create_for, create_page, page},
    exports::wiki_export_name,
    files::{Settings, WorkspaceFiles},
    howto::{parse_faq, search_faq, words},
    pasted::{pasted_name, paths_from_file_urls, paths_from_plist, read_clipboard_file_paths},
    paths,
    search::terms,
    titles::{auto_summarize_field, title_from},
    wiki::{Wiki, Writing, page_path, wiki_path},
};
use regex::Regex;
use serde_json::Map;
use tokio_util::sync::CancellationToken;

/// The moment the generator holds the JavaScript clock at (2026-01-15T12:30:45.123Z).
const FIXED_NOW: i64 = 1_768_480_245_123;
const FAQ: &str = include_str!("../src/faq.json");

/// One recorded call: the input, and the value or the message of the refusal.
struct Case {
    input: Value,
    output: Result<Value, String>,
}

fn cases(file: &str, name: &str) -> Vec<Case> {
    let path = PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/golden").join(format!("{file}.json"));
    let text = std::fs::read_to_string(&path).unwrap_or_else(|error| panic!("{}: {error}", path.display()));
    let body: Value = serde_json::from_str(&text).unwrap_or_else(|error| panic!("{}: {error}", path.display()));
    let rows = body.get(name).and_then(Value::as_array).unwrap_or_else(|| panic!("{file}.json has no {name}"));
    rows.iter()
        .map(|row| Case {
            input: expand(&row["i"]),
            output: match row.get("e") {
                Some(message) => Err(message.as_str().unwrap_or_default().to_owned()),
                None => Ok(row.get("o").cloned().unwrap_or(Value::Null)),
            },
        })
        .collect()
}

/// Puts every `{"$rep": [prefix, unit, count, suffix]}` back into its long string.
fn expand(value: &Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.iter().map(expand).collect()),
        Value::Object(map) => match map.get("$rep").and_then(Value::as_array).filter(|_| map.len() == 1) {
            Some(parts) => {
                let (prefix, unit, count) = (parts[0].as_str().unwrap_or_default(), parts[1].as_str().unwrap_or_default(), parts[2].as_u64().unwrap_or(0));
                let suffix = parts.get(3).and_then(Value::as_str).unwrap_or_default();
                Value::String(format!("{prefix}{}{suffix}", unit.repeat(count as usize)))
            }
            None => Value::Object(map.iter().map(|(key, value)| (key.clone(), expand(value))).collect()),
        },
        other => other.clone(),
    }
}

/// A whole number is a whole number whichever way it was written.
fn canonical(value: &Value) -> Value {
    match value {
        Value::Number(number) => match number.as_f64() {
            Some(float) if float.fract() == 0.0 && float.abs() < 9_007_199_254_740_992.0 && number.as_i64().is_none() => Value::from(float as i64),
            _ => value.clone(),
        },
        Value::Array(items) => Value::Array(items.iter().map(canonical).collect()),
        Value::Object(map) => Value::Object(map.iter().map(|(key, value)| (key.clone(), canonical(value))).collect()),
        other => other.clone(),
    }
}

/// 64-bit FNV-1a over the UTF-8 bytes, as the generator computes it.
fn fnv(text: &str) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    for byte in text.bytes() {
        hash = (hash ^ u64::from(byte)).wrapping_mul(0x0100_0000_01b3);
    }
    format!("{hash:016x}")
}

/// A long string in an answer is kept as its length (in UTF-16 units) and hash.
fn shrink(value: Value) -> Value {
    match value {
        Value::String(text) => {
            let n = text.encode_utf16().count();
            if n > 400 { json!({"$h": fnv(&text), "n": n}) } else { Value::String(text) }
        }
        Value::Array(items) => Value::Array(items.into_iter().map(shrink).collect()),
        Value::Object(map) => Value::Object(map.into_iter().map(|(key, value)| (key, shrink(value))).collect()),
        other => other,
    }
}

/// What differs between zones and clocks is written the same way on both sides: days and times of day
/// in text, the times files were changed, and the wiki's revision.
fn norm(value: Value) -> Value {
    let day = Regex::new(r"\b\d{4}-\d{2}-\d{2}\b").expect("a pattern");
    let clock = Regex::new(r"\b\d{2}:\d{2}\b").expect("a pattern");
    match value {
        Value::String(text) => Value::String(clock.replace_all(&day.replace_all(&text, "<day>"), "<time>").into_owned()),
        Value::Array(items) => Value::Array(items.into_iter().map(norm).collect()),
        Value::Object(map) => {
            Value::Object(map.into_iter().filter(|(key, _)| key != "updatedAt" && key != "revision").map(|(key, value)| (key, norm(value))).collect())
        }
        other => other,
    }
}

fn same(got: &Result<Value, String>, want: &Result<Value, String>) -> bool {
    match (got, want) {
        (Ok(a), Ok(b)) => serde_json::to_string(&canonical(a)).ok() == serde_json::to_string(&canonical(b)).ok(),
        (Err(a), Err(b)) => a == b,
        _ => false,
    }
}

fn report(file: &str, name: &str, total: usize, wrong: &[String]) {
    assert!(wrong.is_empty(), "{file}/{name}: {} of {total} differ\n{}", wrong.len(), wrong.iter().take(5).cloned().collect::<Vec<_>>().join("\n"));
}

/// Runs `run` on every recorded input and compares; reports the first differences with the input.
fn replay(file: &str, name: &str, run: impl Fn(&Value) -> Result<Value, String>) {
    replay_with(file, name, run, |value| value);
}

fn replay_with(file: &str, name: &str, run: impl Fn(&Value) -> Result<Value, String>, post: impl Fn(Value) -> Value) {
    replay_cases(file, name, &cases(file, name), run, post);
}

fn replay_cases(file: &str, name: &str, all: &[Case], run: impl Fn(&Value) -> Result<Value, String>, post: impl Fn(Value) -> Value) {
    let mut wrong = Vec::new();
    for case in all {
        let got = run(&case.input).map(|value| shrink(post(value)));
        let want = case.output.clone().map(&post);
        if !same(&got, &want) {
            wrong.push(format!("input {}\n  want {:?}\n  got  {:?}", case.input, want, got));
        }
    }
    report(file, name, all.len(), &wrong);
}

fn refusal(error: bk_base::Error) -> String {
    error.message().to_owned()
}

fn text(input: &Value) -> Option<&str> {
    input.as_str()
}

fn strings(list: Vec<String>) -> Value {
    Value::Array(list.into_iter().map(Value::from).collect())
}

#[test]
fn queries_and_replies() {
    replay("pure", "terms", |input| terms(input).map(strings).map_err(refusal));
    replay("pure", "titleFrom", |input| Ok(json!(title_from(text(input).unwrap_or_default()))));
    replay("pure", "autoSummarize", |input| auto_summarize_field(input).map_err(refusal));
}

#[test]
fn wiki_paths() {
    replay("pure", "wikiPath", |input| wiki_path(text(input)).map(Value::from).map_err(refusal));
    replay("pure", "pagePath", |input| page_path(text(input)).map(Value::from).map_err(refusal));
    replay("pure", "wikiExportName", |input| Ok(json!(wiki_export_name(input))));
}

#[test]
fn faq() {
    replay("pure", "words", |input| Ok(strings(words(text(input).unwrap_or_default()))));
    let faq = parse_faq(FAQ).expect("the bundled FAQ");
    replay("pure", "searchFaq", |input| {
        let section = input[1].as_str();
        let limit = input[2].as_i64();
        Ok(Value::Array(search_faq(&faq, text(&input[0]).unwrap_or_default(), section, limit)))
    });
    replay("pure", "parseFaq", |input| {
        let given = if text(input) == Some("@bundled") { FAQ } else { text(input).unwrap_or_default() };
        parse_faq(given).map(|faq| faq.to_json()).map_err(refusal)
    });
}

fn stamp(value: Value) -> Value {
    let name = Regex::new(r"\d{4}-\d{2}-\d{2} at \d{2}\.\d{2}\.\d{2}").expect("a pattern");
    match value {
        Value::String(text) => Value::String(name.replace_all(&text, "<stamp>").into_owned()),
        other => other,
    }
}

#[test]
fn pasting() {
    replay_with("pure", "pastedName", |input| Ok(json!(pasted_name(&input[0], &input[1], FIXED_NOW))), stamp);
    replay("pure", "fileUrls", |input| Ok(strings(paths_from_file_urls(text(input).unwrap_or_default()))));
    replay("pure", "plist", |input| Ok(strings(paths_from_plist(text(input).unwrap_or_default()))));
    let mut clipboard = cases("pure", "clipboard");
    // Recorded on a Mac, to which `C:\…` is not a whole path. To Windows, and to the JavaScript there, it is one.
    if cfg!(windows) {
        for case in clipboard.iter_mut().filter(|case| case.input[0] == "win32") {
            if let Some(path) = case.input[1]["FileNameW"].as_str().and_then(|value| value.strip_prefix("latin:")) {
                case.output = Ok(json!([path]));
            }
        }
    }
    let run = |input: &Value| {
        let platform = text(&input[0]).unwrap_or_default();
        let formats = input[1].as_object().cloned().unwrap_or_default();
        let read = |format: &str| -> Option<Vec<u8>> {
            let value = formats.get(format)?.as_str()?;
            if value == "throw" {
                return None;
            }
            Some(match (format, value.strip_prefix("latin:")) {
                ("FileNameW", Some(path)) => path.encode_utf16().chain([0]).flat_map(u16::to_le_bytes).collect(),
                _ => value.as_bytes().to_vec(),
            })
        };
        Ok(strings(read_clipboard_file_paths(&read, platform, input[2].as_u64().unwrap_or(10) as usize)))
    };
    replay_cases("pure", "clipboard", &clipboard, run, |value| value);
}

#[test]
fn ranking_names() {
    replay("files", "nameScore", |input| {
        Ok(paths::name_score(text(&input[0]).unwrap_or_default(), text(&input[1]).unwrap_or_default()).map_or(Value::Null, Value::from))
    });
    replay("files", "rankFound", |input| {
        let list: Vec<(String, bool)> =
            input[1].as_array().into_iter().flatten().map(|row| (row[0].as_str().unwrap_or_default().to_owned(), row[1] == "folder")).collect();
        let (items, more) = paths::rank_found(text(&input[0]).unwrap_or_default(), &list, input[2].as_u64().unwrap_or(0) as usize);
        let items: Vec<Value> =
            items.into_iter().map(|item| json!({"name": item.name, "path": item.path, "kind": if item.folder { "folder" } else { "file" }})).collect();
        Ok(json!({"items": items, "more": more}))
    });
    replay("files", "foldersOf", |input| {
        let list: Vec<String> = input.as_array().into_iter().flatten().filter_map(|path| path.as_str().map(str::to_owned)).collect();
        Ok(strings(paths::folders_of(&list)))
    });
}

fn rows_of(input: &Value) -> Vec<(bool, String)> {
    input.as_array().into_iter().flatten().map(|row| (row[0] == "folder", row[1].as_str().unwrap_or_default().to_owned())).collect()
}

#[test]
fn ordering_names() {
    replay("files", "order", |input| {
        let mut rows = rows_of(input);
        rows.sort_by(|a, b| paths::by_folder_then_name((a.0, &a.1), (b.0, &b.1)));
        Ok(strings(rows.into_iter().map(|row| row.1).collect()))
    });
    let source = cases("files", "order").remove(0).input;
    replay("files", "firstAfter", |input| {
        let mut rows = rows_of(&source);
        rows.sort_by(|a, b| paths::by_folder_then_name((a.0, &a.1), (b.0, &b.1)));
        let view: Vec<(bool, &str)> = rows.iter().map(|row| (row.0, row.1.as_str())).collect();
        Ok(json!(paths::first_after(&view, (input["after"][0] == "folder", input["after"][1].as_str().unwrap_or_default()))))
    });
}

fn workspace(dir: &Path) -> Arc<Workspace> {
    Workspace::open(Opening {
        dir: dir.to_path_buf(),
        version: "test".into(),
        host: Arc::new(Headless::default()),
        scrub: None,
        closing: CancellationToken::new(),
    })
    .expect("a workspace")
}

fn projects() -> Vec<Value> {
    vec![
        json!({"id": "p-portal", "name": "Portal rebuild", "description": "New   portal for the site."}),
        json!({"id": "p-billing", "name": "Billing"}),
        json!({"id": "p-acme", "name": "Acme"}),
    ]
}

fn walk(root: &Path, dir: &Path, out: &mut Map<String, Value>) {
    let mut names: Vec<String> =
        std::fs::read_dir(dir).expect("a folder").map(|entry| entry.expect("an entry").file_name().to_string_lossy().into_owned()).collect();
    names.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
    for name in names {
        let path = dir.join(&name);
        if path.is_dir() {
            walk(root, &path, out);
        } else {
            let relative = path.strip_prefix(root).expect("inside").to_string_lossy().replace('\\', "/");
            out.insert(relative, Value::String(std::fs::read_to_string(&path).expect("a text file")));
        }
    }
}

fn step(ws: &Workspace, wiki: &Arc<Wiki>, step: &Value) -> Result<Value, String> {
    let op = step[0].as_str().unwrap_or_default();
    let (a, b, c) = (&step[1], &step[2], &step[3]);
    let history_id = |at: &Value| -> Option<String> {
        match at.as_u64() {
            Some(n) => wiki.history(a.as_str().unwrap_or_default()).get(n as usize).map(|version| version.id.clone()),
            None => at.as_str().map(str::to_owned),
        }
    };
    let state_projects = || ws.read().docs(Docs::Projects).to_vec();
    let result = match op {
        "tree" => Ok(wiki.tree(&state_projects())),
        "page" => page(ws, wiki, a.as_str()),
        "text" => Ok(wiki.text(a.as_str().unwrap_or_default()).map_or(Value::Null, Value::from)),
        "create" => wiki.create(a.filled("folder"), a.text("title"), b.text("by").unwrap_or("You"), b.text("extra").unwrap_or("")).map(Value::from),
        "createFor" => create_for(ws, wiki, a),
        "createFolder" => wiki.create_folder(a.filled("parent"), a.text("name"), "You").map(Value::from),
        "write" => {
            let base = match c.text("base") {
                Some("@current") => page(ws, wiki, a.as_str()).ok().and_then(|page| page.text("base").map(str::to_owned)),
                Some("@stale") => Some("0000000000000000".to_owned()),
                other => other.map(str::to_owned),
            };
            let options = Writing { by: c.text("by"), note: c.text("note"), base: base.as_deref(), check: None };
            wiki.write(a.as_str().unwrap_or_default(), b.as_str(), &options).map(Value::from)
        }
        "edit" => wiki.edit(a.as_str().unwrap_or_default(), b.as_str(), c.as_str(), &Writing::default()).map(Value::from),
        "move" => wiki.move_to(a.as_str().unwrap_or_default(), b.as_str(), "You").map(Value::from),
        "remove" => wiki.remove(a.as_str().unwrap_or_default(), "You").map(|()| Value::Null),
        "search" => wiki.search(a.as_str(), b.as_u64().map_or(12, |n| n as usize), |_, _| true).map(Value::Array),
        "history" => Ok(Value::Array(wiki.history(a.as_str().unwrap_or_default()).iter().map(|version| version.to_json()).collect())),
        "version" => wiki.version(a.as_str(), history_id(b).as_deref()).map(Value::from),
        "restore" => wiki.restore(a.as_str(), history_id(b).as_deref(), "You").and_then(|path| page(ws, wiki, Some(&path))),
        "projectPages" => {
            let project = projects().into_iter().find(|project| project.text("id") == a.as_str()).unwrap_or(Value::Null);
            Ok(Value::Array(bk_projects::others::Wiki::project_pages(&ProjectPages(wiki.clone()), &project, b.as_str())))
        }
        "exportPlan" => wiki.export_plan(a),
        "exportPages" => wiki.export_pages(a).map(Value::Array),
        "exportFiles" => wiki
            .export_files(a.at("paths"), a.at("title"), a.at("everything") == &Value::Bool(true))
            .map(|files| Value::Array(files.into_iter().map(|file| json!({"path": file.path, "data": file.data})).collect())),
        "catalog" => Ok(Value::from(wiki.catalog(None))),
        other => panic!("unknown step {other}"),
    };
    result.map_err(refusal)
}

fn copy_all(from: &Path, to: &Path) {
    std::fs::create_dir_all(to).expect("a folder");
    for entry in std::fs::read_dir(from).expect("a folder") {
        let entry = entry.expect("an entry");
        let target = to.join(entry.file_name());
        if entry.path().is_dir() {
            copy_all(&entry.path(), &target);
        } else {
            std::fs::copy(entry.path(), target).expect("a copy");
        }
    }
}

/// A wiki the JavaScript wrote (`tests/golden/wiki-js`: pages, history, trash) is read here as it read it.
#[test]
fn a_wiki_the_javascript_wrote_is_read_the_same() {
    let dir = tempfile::tempdir().expect("a folder");
    let ws = workspace(dir.path());
    ws.write().docs_mut(Docs::Projects).extend(projects());
    copy_all(&PathBuf::from(env!("CARGO_MANIFEST_DIR")).join("tests/golden/wiki-js"), &ws.dir().join("wiki"));
    let wiki = Arc::new(Wiki::open(ws.dir(), || {}).expect("a wiki"));
    let all = cases("wiki", "read");
    let mut wrong = Vec::new();
    with_now(FIXED_NOW, || {
        for case in &all {
            let got = step(&ws, &wiki, &case.input).map(|value| shrink(norm(value)));
            if !same(&got, &case.output) {
                wrong.push(format!("input {}\n  want {:?}\n  got  {:?}", case.input, case.output, got));
            }
        }
    });
    report("wiki", "read", all.len(), &wrong);
}

#[test]
fn the_wiki_does_what_the_javascript_did() {
    let dir = tempfile::tempdir().expect("a folder");
    let ws = workspace(dir.path());
    {
        let mut state = ws.write();
        state.docs_mut(Docs::Projects).extend(projects());
    }
    let wiki = Arc::new(Wiki::open(ws.dir(), || {}).expect("a wiki"));
    let all = cases("wiki", "script");
    let mut wrong = Vec::new();
    // The JavaScript ran with its clock held; the versions' names are made of it.
    with_now(FIXED_NOW, || {
        for case in &all {
            let got = step(&ws, &wiki, &case.input).map(|value| shrink(norm(value)));
            let want = case.output.clone();
            if !same(&got, &want) {
                wrong.push(format!("input {}\n  want {:?}\n  got  {:?}", case.input, want, got));
            }
        }
    });
    report("wiki", "script", all.len(), &wrong);

    let mut files = Map::new();
    walk(wiki.root(), wiki.root(), &mut files);
    let got = shrink(norm(Value::Object(files)));
    let want = cases("wiki", "files").remove(0).output;
    if !same(&Ok(got.clone()), &want) {
        let want = want.unwrap_or_default();
        let (got, want) = (got.as_object().expect("an object"), want.as_object().expect("an object"));
        let mut lines: Vec<String> = Vec::new();
        for key in want.keys().filter(|key| !got.contains_key(*key)) {
            lines.push(format!("missing {key}"));
        }
        for key in got.keys().filter(|key| !want.contains_key(*key)) {
            lines.push(format!("extra {key}"));
        }
        for (key, value) in want.iter().filter(|(key, value)| got.get(*key).is_some_and(|other| other != *value)) {
            lines.push(format!("differs {key}\n  want {value}\n  got  {}", got[key]));
        }
        panic!("the wiki's files differ:\n{}", lines.join("\n"));
    }
}

/// What a file's change time was is not compared.
fn wipe(value: Value) -> Value {
    match value {
        Value::Array(items) => Value::Array(items.into_iter().map(wipe).collect()),
        Value::Object(map) => {
            Value::Object(map.into_iter().filter(|(key, _)| key != "mtime" && key != "modified").map(|(key, value)| (key, wipe(value))).collect())
        }
        other => other,
    }
}

/// Every text in a value, changed by `change`.
fn texts(value: Value, change: &impl Fn(String) -> String) -> Value {
    match value {
        Value::String(text) => Value::String(change(text)),
        Value::Array(items) => Value::Array(items.into_iter().map(|item| texts(item, change)).collect()),
        Value::Object(map) => Value::Object(map.into_iter().map(|(key, item)| (key, texts(item, change))).collect()),
        other => other,
    }
}

fn hide(value: Value, dir: &Path) -> Value {
    let top = dir.to_string_lossy().into_owned();
    let name = dir.file_name().map(|name| name.to_string_lossy().into_owned()).unwrap_or_default();
    let parent = dir.parent().map(|parent| parent.to_string_lossy().into_owned()).unwrap_or_default();
    texts(value, &|text| {
        let text = text.replace(&top, "{D}").replace(&name, "{N}").replace(&parent, "{T}");
        // A path inside the folder: `\` on Windows, as the JavaScript joins it there, and `/` in the recorded answers.
        if cfg!(windows) && text.starts_with("{D}") { text.replace('\\', "/") } else { text }
    })
}

#[tokio::test]
async fn folders_list_and_find_as_the_javascript_did() {
    let made = tempfile::Builder::new().prefix("bk-wiki-files-").tempdir().expect("a folder");
    // Without Windows' `\\?\` in front, as the app names a folder.
    let dir = bk_base::os::realpath(made.path()).expect("a real path");
    let put = |path: &str, text: String| {
        let file = dir.join(path);
        std::fs::create_dir_all(file.parent().expect("a parent")).expect("a folder");
        std::fs::write(file, text).expect("a file");
    };
    for path in [
        "b-dir/in.txt",
        "A-dir/in.txt",
        "a2.txt",
        "a10.txt",
        "a01.txt",
        ".hidden",
        "readme.md",
        "src/button.tsx",
        "src/ButtonGroup.tsx",
        "node_modules/button/index.js",
        ".dot/button.txt",
        "docs/readme.md",
        "ünï/çode.txt",
        "a b.txt",
    ] {
        put(path, "x".repeat(path.encode_utf16().count()));
    }
    std::fs::create_dir_all(dir.join("empty")).expect("a folder");
    #[cfg(unix)]
    use std::os::unix::fs::{symlink as link_folder, symlink as link_file};
    // On Windows a link says what it leads to, and making one takes Developer Mode or an administrator.
    #[cfg(windows)]
    use std::os::windows::fs::{symlink_dir as link_folder, symlink_file as link_file};
    link_folder(&dir, dir.join("src").join("loop")).expect("a link");
    link_folder(dir.join("docs"), dir.join("link-to-docs")).expect("a link");
    link_file(dir.join("nowhere"), dir.join("broken")).expect("a link");
    for i in 0..12 {
        put(&format!("many/f{i:02}.bin"), "y".repeat(i));
    }

    let data = tempfile::tempdir().expect("a folder");
    let ws = workspace(data.path());
    {
        let mut state = ws.write();
        state.bots_mut().push(Bot { id: "bot-1".into(), name: "Bot".into(), ..Bot::default() });
        state.docs_mut(Docs::Projects).push(json!({"id": "p1", "folder": dir.to_string_lossy(), "folders": [dir.to_string_lossy()]}));
        state.push_chat(Chat { id: "c".into(), bot_id: "bot-1".into(), project_id: Some("p1".into()), ..Chat::default() });
    }
    let files = WorkspaceFiles::new(Settings { git: dir.join("no-such-git").to_string_lossy().into_owned(), home: dir.clone(), ..Settings::default() });
    let prepare = |input: &Value| -> Value { texts(input.clone(), &|text| text.replace("{D}", &dir.to_string_lossy())) };
    for (name, list) in [("list", true), ("find", false)] {
        let all = cases("files", name);
        let mut wrong = Vec::new();
        for case in &all {
            let query = prepare(&case.input);
            let got = if list { files.list(&ws, &query).await } else { files.find(&ws, &query).await };
            let got = got.map(|value| shrink(hide(wipe(value), &dir))).map_err(refusal);
            if !same(&got, &case.output) {
                wrong.push(format!("input {}\n  want {:?}\n  got  {:?}", case.input, case.output, got));
            }
        }
        report("files", name, all.len(), &wrong);
    }
}

#[test]
fn a_created_page_for_a_project_is_the_one_the_javascript_made() {
    let dir = tempfile::tempdir().expect("a folder");
    let ws = workspace(dir.path());
    ws.write().docs_mut(Docs::Projects).extend(projects());
    let wiki = Wiki::open(ws.dir(), || {}).expect("a wiki");
    let made = create_for(&ws, &wiki, &json!({"kind": "project", "id": "p-portal"})).expect("a page");
    assert_eq!(made, "projects/portal-rebuild.md");
    let held = wiki.text("projects/portal-rebuild.md").expect("its text");
    assert!(held.starts_with("# Portal rebuild\n") && held.ends_with("## From the project record\n\n- New portal for the site.\n"), "{held}");
    assert_eq!(create_page(&wiki, &json!({"folder": "goals", "title": "Acme Corp"})).expect("a page"), "goals/acme-corp.md");
}
