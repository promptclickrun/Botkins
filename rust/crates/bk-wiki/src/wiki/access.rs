//! Which pages a bot may use, and the pages a message can name with "#".
//!
//! With access for all bots (the default) they may use every page. A bot limited to certain
//! projects may use a page only when the page is about them: it is a project's own page, or links
//! to one, and every project it is about is one the bot has access to. Every bot may read the
//! guide and the templates; only a bot with the whole wiki may change them (see [`super::tools`]).

use bk_base::{Error, Json, Result, Value, js, json, refuse};
use bk_core::rules;
use bk_state::{Bot, Docs, State};
use indexmap::IndexMap;

use super::{
    GUIDE, MENTION_MAX, Page, Wiki, is_template,
    text::{Hit, Target, Titled, describe, fold, humanize, link_targets, named, resolve_target},
};

/// The project a page stands for.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Record {
    pub id: String,
    pub name: String,
}

impl Record {
    pub fn to_json(&self) -> Value {
        json!({"kind": "project", "id": self.id, "name": self.name})
    }
}

/// The project records a page stands for: a page in projects/ with a project's name. Names are
/// not unique, so a page can stand for several records.
pub fn records(state: &State, page: &Page) -> Vec<Record> {
    if page.template || !page.path.get(..9).is_some_and(|start| start.eq_ignore_ascii_case("projects/")) {
        return Vec::new();
    }
    let title = fold(js::trim(&page.title));
    state
        .docs(Docs::Projects)
        .iter()
        .filter(|project| fold(js::trim(&js::string(project.at("name")))) == title)
        .map(|project| Record { id: js::string(project.at("id")), name: js::string(project.at("name")) })
        .collect()
}

/// True when these bots may use the whole wiki.
pub fn open(state: &State, bots: &[&Bot]) -> bool {
    rules::all_access(state) || bots.iter().all(|bot| rules::bot_access(bot).yes("all"))
}

/// Whether every one of `bots` may use a page.
pub fn allowed(state: &State, bots: &[&Bot], page: &Page, pages: &IndexMap<String, Page>) -> bool {
    if open(state, bots) {
        return true;
    }
    if page.path == GUIDE || page.template {
        return true;
    }
    let own = records(state, page);
    let linked: Vec<Record> = page.links.iter().filter_map(|path| pages.get(path)).flat_map(|other| records(state, other)).collect();
    if own.is_empty() && linked.is_empty() {
        return false;
    }
    bots.iter().all(|bot| {
        rules::bot_access(bot).yes("all")
            || own.iter().chain(&linked).all(|record| state.doc(Docs::Projects, &record.id).is_some_and(|project| rules::can_use_project(state, bot, project)))
    })
}

/// Whether `bots` could use a page at `path` holding exactly `text` (the text as it would be stored).
pub fn allowed_text(wiki: &Wiki, state: &State, bots: &[&Bot], path: &str, text: &str) -> bool {
    if open(state, bots) {
        return true;
    }
    let scan = wiki.scan();
    let titled: Vec<Titled> = scan.pages.values().filter(|page| !page.template).map(|page| Titled { path: &page.path, title: &page.title }).collect();
    let lookup = |other: &str| scan.lookup(other);
    let links: Vec<String> = link_targets(text)
        .into_iter()
        .filter_map(|target| match target {
            Target::Name { name, .. } => named(&titled, &name).map(|page| Hit { path: page.path.to_owned(), exists: true }),
            Target::Path { target, .. } => resolve_target(path, &target, &lookup),
        })
        .filter(|hit| hit.exists && hit.path != path)
        .map(|hit| hit.path)
        .collect();
    let page = Page { path: path.to_owned(), title: describe(path, text).0, links, template: is_template(path), ..Page::default() };
    allowed(state, bots, &page, &scan.pages)
}

/// Pages a chat's bots may mention with "#", newest first.
pub fn mentionables(wiki: &Wiki, state: &State, bots: &[&Bot], limit: usize) -> Vec<Value> {
    let scan = wiki.scan();
    let mut pages: Vec<&Page> = scan.pages.values().filter(|page| !page.template && allowed(state, bots, page, &scan.pages)).collect();
    pages.sort_by_key(|page| std::cmp::Reverse(page.updated_at));
    pages
        .into_iter()
        .take(limit)
        .map(|page| {
            let hint = if page.path.contains('/') { humanize(page.path.split('/').next().unwrap_or("")) } else { "Wiki".to_owned() };
            json!({"path": page.path, "title": page.title, "hint": hint, "modified": page.updated_at})
        })
        .collect()
}

/// A mentioned page for the model, `{ label, path, text }`. Refuses when the chat's bots can't use it.
pub fn mention(wiki: &Wiki, state: &State, bots: &[&Bot], value: Option<&str>) -> Result<Value> {
    let path = wiki.page_at(value)?;
    let scan = wiki.scan();
    let Some(page) = scan.pages.get(&path).filter(|page| !page.template) else { refuse!("A mentioned wiki page no longer exists: {path}") };
    if !allowed(state, bots, page, &scan.pages) {
        let who = if bots.len() > 1 {
            "Not every bot in this chat has".to_owned()
        } else {
            format!("{} doesn't have", bots.first().map_or("", |bot| bot.name.as_str()))
        };
        return Err(Error::new(format!("{who} access to the wiki page “{}”.", page.title)));
    }
    let long = js::len(&page.content) > MENTION_MAX;
    let shown = if long { js::head(&page.content, MENTION_MAX) } else { &page.content };
    let lead = if long {
        format!("Its first {MENTION_MAX} characters follow; wiki_read returns all of it")
    } else {
        "Its full text follows, so there is no need to read it again".to_owned()
    };
    Ok(json!({
        "label": page.title,
        "path": path,
        "text": format!("#{} is the wiki page {path}. {lead}:\n{}", page.title, js::trim_end(shown)),
    }))
}
