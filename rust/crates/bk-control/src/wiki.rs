//! The wiki: pages and sections found by what a person typed (`control-wiki.mjs`).
//!
//! A page is named by its path (`projects/website.md`, or `projects/website`), or by its title when
//! only one page has it. A section (a folder) is named by its path. The app's own calls do the work
//! and check what they are given; these calls find the page, and say what is wrong in plain words.
//! A page's text is a person's or a bot's text, and goes through as it is.

use std::sync::LazyLock;

use bk_base::{Json, Map, Result, Value, js, json, time};
use bk_state::Docs;
use regex::Regex;
use unicode_normalization::UnicodeNormalization;

use crate::{
    api::{Api, Req, bad, coded, text},
    lookup::by_id_or_name,
};

/// Characters in one page.
const PAGE_MAX: usize = 200_000;
const GENERATED: [&str; 2] = ["index.md", "log.md"];
/// What the app says when the page is not the one that was read.
const CHANGED: &str = "This page changed while you were editing it.";

fn fold(value: &str) -> String {
    value.nfc().collect::<String>().to_lowercase()
}

/// What a name stands for: a page or a section.
struct Found {
    kind: &'static str,
    path: String,
    title: Value,
    pages: usize,
}

async fn tree(req: &Req) -> Result<Value> {
    req.handler("wikiTree", vec![]).await
}

fn list_of<'a>(value: &'a Value, key: &str) -> &'a [Value] {
    value.at(key).as_array().map_or(&[], Vec::as_slice)
}

/// A page or a section by what a person typed: its path (with or without .md, in any letter case),
/// else the title that only one page has. `only` is "page" or "section" to refuse the other.
async fn find(req: &Req, reference: &Value, only: Option<&str>) -> Result<Found> {
    static LEADING: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"^(\.?/)+").expect("a fixed pattern"));
    static TRAILING: LazyLock<Regex> = LazyLock::new(|| Regex::new(r"/+$").expect("a fixed pattern"));
    let wanted = text(reference, 240, "a page's path or title")?;
    let whole = tree(req).await?;
    let slashed = wanted.replace('\\', "/");
    let key = fold(&TRAILING.replace(&LEADING.replace(&slashed, ""), ""));
    let pages = list_of(&whole, "pages");
    let by_path = |path: &str| pages.iter().find(|page| fold(&js::string(page.at("path"))) == path);
    let folder = list_of(&whole, "folders").iter().find(|path| fold(&js::string(path)) == key);
    let made = GENERATED.iter().find(|path| **path == key);
    let page = |entry: &Value| Found { kind: "page", path: js::string(entry.at("path")), title: entry.at("title").clone(), pages: 0 };
    let found = if key.ends_with(".md") && by_path(&key).is_some() {
        by_path(&key).map(page)
    } else if let Some(made) = made {
        Some(Found { kind: "page", path: (*made).to_owned(), title: json!(if *made == "index.md" { "Index" } else { "Log" }), pages: 0 })
    } else if let Some(folder) = folder {
        let prefix = format!("{}/", js::string(folder));
        let inside = pages.iter().filter(|entry| js::string(entry.at("path")).starts_with(&prefix) && !crate::api::truth(entry.at("template"))).count();
        Some(Found { kind: "section", path: js::string(folder), title: Value::Null, pages: inside })
    } else if let Some(entry) = by_path(&format!("{key}.md")) {
        Some(page(entry))
    } else {
        let titled: Vec<&Value> =
            pages.iter().filter(|entry| !crate::api::truth(entry.at("template")) && fold(js::trim(&js::string(entry.at("title")))) == fold(&wanted)).collect();
        if titled.len() > 1 {
            let paths: Vec<String> = titled.iter().map(|entry| js::string(entry.at("path"))).collect();
            return Err(coded("AMBIGUOUS", format!("More than one page is called {wanted}. Use its path: {}.", paths.join(", "))));
        }
        titled.first().map(|entry| page(entry))
    };
    let Some(found) = found else { return Err(coded("NOT_FOUND", format!("There is no page or section called {wanted}. See `botkins wiki tree`."))) };
    if only == Some("page") && found.kind != "page" {
        return Err(bad(format!("{} is a section, not a page. See `botkins wiki tree`.", found.path)));
    }
    if only == Some("section") && found.kind != "section" {
        return Err(bad(format!("{} is a page, not a section. See `botkins wiki tree`.", found.path)));
    }
    Ok(found)
}

impl Found {
    fn view(&self) -> Value {
        let mut shown = Map::new();
        shown.insert("kind".into(), json!(self.kind));
        shown.insert("path".into(), json!(self.path));
        if self.kind == "page" {
            shown.insert("title".into(), self.title.clone());
            if GENERATED.contains(&self.path.as_str()) {
                shown.insert("generated".into(), json!(true));
            }
        } else {
            shown.insert("pages".into(), json!(self.pages));
        }
        Value::Object(shown)
    }
}

/// A page without its text: what the command line shows after a change.
fn plain(page: &Value) -> Value {
    let mut shown = page.as_object().cloned().unwrap_or_default();
    for key in ["content", "links", "backlinks", "missing"] {
        shown.shift_remove(key);
    }
    Value::Object(shown)
}

async fn view(req: &Req, path: &Value) -> Result<Value> {
    Ok(plain(&req.handler("wikiPage", vec![path.clone()]).await?))
}

/// The version of a page by its id, or by the start of its id when only one version has it.
async fn version(req: &Req, path: &str, reference: &Value) -> Result<Value> {
    let wanted = text(reference, 100, "a version (its id from `botkins wiki history`)")?;
    let history = req.handler("wikiHistory", vec![json!(path)]).await?;
    let list = history.as_array().map_or(&[][..], Vec::as_slice);
    let some: Vec<&Value> = match list.iter().find(|entry| entry.text("id") == Some(wanted.as_str())) {
        Some(exact) => vec![exact],
        None => list.iter().filter(|entry| entry.text("id").is_some_and(|id| id.starts_with(&wanted))).collect(),
    };
    if some.len() > 1 {
        return Err(coded("AMBIGUOUS", format!("More than one version starts with {wanted}. Give more of its id.")));
    }
    let Some(found) = some.first() else { return Err(coded("NOT_FOUND", format!("There is no version {wanted} of {path}. See `botkins wiki history`."))) };
    Ok(dated(found))
}

/// A version with its time as ISO text.
fn dated(entry: &Value) -> Value {
    let mut shown = entry.as_object().cloned().unwrap_or_default();
    let at = js::to_number(entry.at("time"));
    shown.insert("time".into(), if at.is_finite() { json!(time::iso(at as i64)) } else { Value::Null });
    Value::Object(shown)
}

fn body(value: &Value) -> Result<String> {
    let Some(given) = value.as_str().filter(|given| !js::trim(given).is_empty()) else { return Err(bad("Give the page's text. A page needs some text.")) };
    if js::len(given) > PAGE_MAX {
        return Err(bad(format!("A page holds up to {} characters. Split this one into several pages.", js::grouped(PAGE_MAX as f64))));
    }
    Ok(given.to_owned())
}

/// The pages that an export of this scope holds: a whole wiki, or a page with the pages around it.
async fn plan(req: &Req, options: &Value) -> Result<Value> {
    let scope = options.text("scope").filter(|scope| ["all", "page", "project"].contains(scope));
    let Some(scope) = scope else { return Err(bad("Choose what to export: all, page or project.")) };
    if scope == "all" {
        return req.handler("wikiExportPlan", vec![json!({"scope": scope})]).await;
    }
    let page = find(req, options.at("page"), Some("page")).await?;
    req.handler("wikiExportPlan", vec![json!({"scope": scope, "path": page.path})]).await
}

/// Registers the calls of this area.
pub fn add(api: &mut Api) {
    // Every section and page, with each page's title, summary and links, and the projects that have no page yet.
    api.thin("wiki.tree", "wikiTree", |_| Ok(vec![]));
    api.add("wiki.find", |req| async move { Ok(find(&req, req.arg(0), None).await?.view()) });
    api.add("wiki.page", |req| async move {
        let page = find(&req, req.arg(0), Some("page")).await?;
        req.handler("wikiPage", vec![json!(page.path)]).await
    });
    api.thin("wiki.search", "searchWiki", |req| Ok(vec![json!(text(req.arg(0), 500, "some words to search for")?)]));
    api.add("wiki.add", add_page);
    api.add("wiki.addFolder", |req| async move {
        let data = req.options(0).clone();
        if !data.is_object() {
            return Err(bad("Give the section's name."));
        }
        let parent = if data.has("parent") { find(&req, data.at("parent"), Some("section")).await?.path } else { String::new() };
        let name = text(data.at("name"), 120, "the section's name")?;
        let path = req.handler("createWikiFolder", vec![json!({"parent": parent, "name": name})]).await?;
        Ok(json!({"path": path}))
    });
    // Replaces a page's text. `base` is the revision that the caller read: a page that changed since is not overwritten.
    api.add("wiki.save", |req| async move {
        let page = find(&req, req.arg(0), Some("page")).await?;
        let content = body(req.arg(1))?;
        let base = req.arg(2);
        if !base.is_null() && base.as_str().is_none_or(|text| js::trim(text).is_empty() || js::len(text) > 64) {
            return Err(bad("Give the revision as it was read."));
        }
        let before = req.handler("wikiPage", vec![json!(page.path)]).await?.at("base").clone();
        let mut args = vec![json!(page.path), json!(content)];
        if let Some(base) = base.as_str() {
            args.push(json!(js::trim(base)));
        }
        match req.handler("saveWikiPage", args).await {
            Ok(saved) => {
                let mut answer = plain(&saved).as_object().cloned().unwrap_or_default();
                answer.insert("changed".into(), json!(saved.at("base") != &before));
                Ok(Value::Object(answer))
            }
            Err(error) if error.message() == CHANGED => {
                Err(coded("CHANGED", format!("The page {} changed after revision {}.", page.path, js::trim(&js::string(base)))))
            }
            Err(error) => Err(error),
        }
    });
    // Moves or renames a page or a section to a new path. Links to it in other pages follow.
    api.add("wiki.move", |req| async move {
        let item = find(&req, req.arg(0), None).await?;
        let to = text(req.arg(1), 240, "the new path, such as projects/new-name.md")?;
        let path = req.handler("moveWiki", vec![json!(item.path), json!(to)]).await?;
        Ok(json!({"kind": item.kind, "from": item.path, "to": path}))
    });
    // Removes a page, or a section with its pages. The app keeps what it removed in the wiki's own trash folder.
    api.add("wiki.remove", |req| async move {
        let item = find(&req, req.arg(0), None).await?;
        req.handler("deleteWiki", vec![json!(item.path)]).await?;
        let mut answer = Map::new();
        answer.insert("removed".into(), json!(item.path));
        answer.insert("kind".into(), json!(item.kind));
        if item.kind == "section" {
            answer.insert("pages".into(), json!(item.pages));
        }
        Ok(Value::Object(answer))
    });
    api.add("wiki.history", |req| async move {
        let page = find(&req, req.arg(0), Some("page")).await?;
        let history = req.handler("wikiHistory", vec![json!(page.path)]).await?;
        let versions: Vec<Value> = history.as_array().map_or(&[][..], Vec::as_slice).iter().map(dated).collect();
        Ok(json!({"path": page.path, "title": page.title, "versions": versions}))
    });
    api.add("wiki.version", |req| async move {
        let page = find(&req, req.arg(0), Some("page")).await?;
        let found = version(&req, &page.path, req.arg(1)).await?;
        let words = req.handler("wikiVersion", vec![json!(page.path), found.at("id").clone()]).await?;
        let mut answer = Map::new();
        answer.insert("path".into(), json!(page.path));
        answer.extend(found.as_object().cloned().unwrap_or_default());
        answer.insert("text".into(), words);
        Ok(Value::Object(answer))
    });
    api.add("wiki.restore", |req| async move {
        let page = find(&req, req.arg(0), Some("page")).await?;
        let found = version(&req, &page.path, req.arg(1)).await?;
        let restored = req.handler("restoreWikiVersion", vec![json!(page.path), found.at("id").clone()]).await?;
        let mut answer = view(&req, restored.at("path")).await?.as_object().cloned().unwrap_or_default();
        answer.insert("restored".into(), found.at("id").clone());
        Ok(Value::Object(answer))
    });
    api.add("wiki.exportPlan", |req| async move { plan(&req, &req.object(0)).await });
    // An export as a file in the answer. The caller writes the file. A PDF is laid out by the window, so it is not offered.
    api.add("wiki.export", |req| async move {
        let options = req.object(0);
        let format = options.text("format");
        if format == Some("pdf") {
            return Err(coded("UNSUPPORTED", "A PDF is laid out by the app's window. Export a web page (--format html) and print it to PDF in a browser."));
        }
        let Some(format) = format.filter(|format| ["zip", "html"].contains(format)) else { return Err(bad("Choose a format: zip or html.")) };
        let chosen = plan(&req, &options).await?;
        let pages = list_of(&chosen, "pages");
        if pages.is_empty() {
            return Err(coded("NOT_FOUND", "The wiki has no pages to export."));
        }
        let paths: Vec<Value> = pages.iter().map(|page| page.at("path").clone()).collect();
        let file = req.handler("exportWikiFile", vec![json!({"format": format, "paths": paths, "title": chosen.at("title")})]).await?;
        let mut answer = Map::new();
        answer.insert("pages".into(), json!(pages.len()));
        answer.extend(file.as_object().cloned().unwrap_or_default());
        Ok(Value::Object(answer))
    });
}

/// A new page. `data` is { title, folder?, text? } or { for: <project> }. A page for a project starts
/// from the project's record. The text, when it is given, replaces the folder's template.
async fn add_page(req: Req) -> Result<Value> {
    let data = req.options(0).clone();
    if !data.is_object() {
        return Err(bad("Give the page's title."));
    }
    if data.has("for") {
        if data.has("title") || data.has("folder") || data.has("text") {
            return Err(bad(
                "A page for a project takes its title and its place from the project. Give only the project, and change the page afterwards with `botkins wiki save`.",
            ));
        }
        let wanted = text(data.at("for"), 200, "a project's name or id")?;
        let projects = req.ws.read().docs(Docs::Projects).to_vec();
        let project = by_id_or_name(&projects, &wanted, "project", "botkins projects list")?.clone();
        let path = req.handler("createWikiPageFor", vec![json!({"kind": "project", "id": project.at("id")})]).await?;
        return view(&req, &path).await;
    }
    let title = text(data.at("title"), 120, "the page's title, up to 120 characters")?;
    let folder = if data.has("folder") { find(&req, data.at("folder"), Some("section")).await?.path } else { String::new() };
    // Checked before the page is made, so that a text that is too long leaves no empty page.
    let content = if data.has("text") { Some(body(data.at("text"))?) } else { None };
    let path = req.handler("createWikiPage", vec![json!({"folder": folder, "title": title})]).await?;
    if let Some(content) = content
        && let Err(error) = req.handler("saveWikiPage", vec![path.clone(), json!(content)]).await
    {
        // The page that was just made is of no use without its text.
        let _ = req.handler("deleteWiki", vec![path.clone()]).await;
        return Err(error);
    }
    view(&req, &path).await
}
