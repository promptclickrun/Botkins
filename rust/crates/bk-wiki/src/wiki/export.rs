//! Exporting the wiki: what a scope would hold, the pages' text for the app's page to lay out, and
//! the files of a Markdown export.

use bk_base::{Json, Result, Value, js, json, now_ms, refuse};
use indexmap::IndexMap;

use super::text::{fold, link};
use super::{GUIDE, INDEX, LOG, MAX_PAGES, Page, Wiki, day, humanize};
use crate::collate::compare;

/// A file of an export.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct ExportFile {
    pub path: String,
    pub data: String,
    /// When the page last changed.
    pub time: Option<i64>,
}

fn section(page_path: &str) -> String {
    if page_path.contains('/') { humanize(page_path.split('/').next().unwrap_or("")) } else { "General".to_owned() }
}

fn view(page: &Page, why: &str) -> (String, String, String, &'static str, Value) {
    let why: &'static str = match why {
        "start" => "start",
        "linked" => "linked",
        _ => "related",
    };
    let section = section(&page.path);
    let value = json!({"path": page.path, "title": page.title, "section": section, "why": why});
    (section, page.title.clone(), page.path.clone(), why, value)
}

impl Wiki {
    /// The pages one export would hold. `scope` is "all", or "project" or "page" with the `path` of
    /// the page to start from. `why` is "start", "linked" (the start page links to it, or it links to
    /// the start page) or "related" (one step further). A "project" export goes two steps from the
    /// start page, a "page" export one.
    pub fn export_plan(&self, request: &Value) -> Result<Value> {
        let scope = request.text("scope");
        let scan = self.scan();
        if scope == Some("all") {
            let mut all: Vec<_> = scan.pages.values().filter(|page| !page.template).map(|page| view(page, "start")).collect();
            all.sort_by(|a, b| compare(&a.0, &b.0).then_with(|| compare(&a.1, &b.1)));
            return Ok(json!({"title": "Wiki", "pages": all.into_iter().map(|item| item.4).collect::<Vec<_>>()}));
        }
        if !matches!(scope, Some("project" | "page")) {
            refuse!("Choose what to export.");
        }
        let path = match request.at("path") {
            Value::Null => Some(""),
            other => other.as_str(),
        };
        let start = self.page_at(path)?;
        let Some(start) = scan.pages.get(&start).filter(|page| !page.template) else { refuse!("Choose the page to export.") };
        let around = |page: &Page| -> Vec<&Page> {
            let mut seen: Vec<&String> = Vec::new();
            for path in page.links.iter().chain(&page.backlinks) {
                if !seen.contains(&path) {
                    seen.push(path);
                }
            }
            seen.into_iter()
                .filter_map(|path| scan.pages.get(path))
                .filter(|other| !other.template && other.path != GUIDE && other.path != start.path)
                .collect()
        };
        let depth = if scope == Some("page") { 1 } else { 2 };
        let mut found: IndexMap<String, (String, String, String, &'static str, Value)> = IndexMap::new();
        found.insert(start.path.clone(), view(start, "start"));
        let mut frontier: Vec<&Page> = vec![start];
        for step in 1..=depth {
            let mut next: Vec<&Page> = Vec::new();
            for page in &frontier {
                for other in around(page) {
                    if found.contains_key(&other.path) {
                        continue;
                    }
                    found.insert(other.path.clone(), view(other, if step == 1 { "linked" } else { "related" }));
                    next.push(other);
                }
            }
            frontier = next;
        }
        let rank = |why: &str| match why {
            "start" => 0,
            "linked" => 1,
            _ => 2,
        };
        let mut all: Vec<_> = found.into_values().collect();
        all.sort_by(|a, b| rank(a.3).cmp(&rank(b.3)).then_with(|| compare(&a.0, &b.0)).then_with(|| compare(&a.1, &b.1)));
        Ok(json!({"title": start.title, "pages": all.into_iter().map(|item| item.4).collect::<Vec<_>>()}))
    }

    /// The text of the given pages, for an export the app's page lays out:
    /// `[{ path, title, section, content }]`.
    pub fn export_pages(&self, paths: &Value) -> Result<Vec<Value>> {
        let Some(list) = paths.as_array().filter(|list| !list.is_empty() && list.len() <= MAX_PAGES) else { refuse!("Choose at least one page to export.") };
        let scan = self.scan();
        let mut chosen: Vec<String> = Vec::new();
        for item in list {
            let path = self.page_at(item.as_str())?;
            if !chosen.contains(&path) {
                chosen.push(path);
            }
        }
        chosen
            .into_iter()
            .map(|path| {
                let Some(page) = scan.pages.get(&path) else { refuse!("There is no wiki page at {path}.") };
                Ok(json!({"path": path, "title": page.title, "section": section(&path), "content": &*page.content}))
            })
            .collect()
    }

    /// The files of a Markdown export: the chosen pages at their places, with a contents page. With
    /// `everything`, the whole wiki as it is on disk: templates, the guide, the index and the log too.
    pub fn export_files(&self, paths: &Value, title: &Value, everything: bool) -> Result<Vec<ExportFile>> {
        let scan = self.scan();
        let time = |path: &str| scan.pages.get(path).map_or_else(now_ms, |page| page.updated_at);
        if everything {
            let mut files: Vec<ExportFile> =
                scan.pages.values().map(|page| ExportFile { path: page.path.clone(), data: page.content.to_string(), time: Some(page.updated_at) }).collect();
            for name in [INDEX, LOG] {
                if let Some(text) = self.text(name) {
                    files.push(ExportFile { path: name.to_owned(), data: text, time: None });
                }
            }
            return Ok(files);
        }
        let chosen = self.export_pages(paths)?;
        let heading = if title.is_null() { "Wiki export".to_owned() } else { js::one_line(&js::string(title)) };
        let mut lines = vec![
            format!("# {heading}"),
            String::new(),
            format!("Exported from the Botkins wiki on {}. {} {}", day(now_ms()), chosen.len(), if chosen.len() == 1 { "page." } else { "pages." }),
        ];
        let mut sections: Vec<String> = Vec::new();
        for page in &chosen {
            let name = page.text("section").unwrap_or_default().to_owned();
            if !sections.contains(&name) {
                sections.push(name);
            }
        }
        sections.sort_by(|a, b| a.encode_utf16().cmp(b.encode_utf16()));
        for name in sections {
            lines.push(String::new());
            lines.push(format!("## {name}"));
            lines.push(String::new());
            let mut inside: Vec<&Value> = chosen.iter().filter(|page| page.text("section") == Some(name.as_str())).collect();
            inside.sort_by(|a, b| compare(a.text("title").unwrap_or_default(), b.text("title").unwrap_or_default()));
            for page in inside {
                let path = page.text("path").unwrap_or_default();
                let summary = scan.pages.get(path).map(|page| page.summary.as_str()).unwrap_or_default();
                lines.push(format!("- {}{}", link(path, page.text("title")), if summary.is_empty() { String::new() } else { format!(": {summary}") }));
            }
        }
        // A page of the wiki named index.md keeps its name; the contents page then takes another.
        let taken = chosen.iter().any(|page| fold(page.text("path").unwrap_or_default()) == "index.md");
        let mut files = vec![ExportFile { path: if taken { "contents.md" } else { "index.md" }.to_owned(), data: lines.join("\n") + "\n", time: None }];
        for page in &chosen {
            let path = page.text("path").unwrap_or_default();
            files.push(ExportFile { path: path.to_owned(), data: page.text("content").unwrap_or_default().to_owned(), time: Some(time(path)) });
        }
        Ok(files)
    }
}
