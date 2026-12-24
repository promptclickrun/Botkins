//! Puts what the workspace can look up in the host: the calls the apps make, the fields they are
//! shown, the parts of a prompt, the tools a bot gets, and the two traits other features ask of it
//! (`Mentions`, `Titles`). Follows the handlers of `runtime.mjs` that belong to these modules.
//!
//! A few things belong to other features (the Inbox's reads, the phone link's uploads, the layout
//! of a document). The host gives them with the `set_*` methods once it has them; until then each
//! answers as a host without that feature does.

use std::{
    path::Path,
    sync::{Arc, Weak},
};

use bk_base::{Error, Json, Result, Value, js, json::truthy, now_ms};
use bk_core::{Call, Registry, Workspace};
use bk_state::{Chat, Docs, Run, State};
use bk_talk::canvas::validate_attachments;
use parking_lot::RwLock;
use serde_json::json;

use crate::{
    exports::{Exports, ProviderLimits, UsageLayout, WikiLayout, request_of},
    files::{Settings, WorkspaceFiles},
    howto::{HowTo, HowToTools},
    mentions::{Alone, Mentions, Outside},
    pasted::{Uploads, save_pasted_file},
    search::{self, SearchTools},
    titles::{Naming, Summaries},
    usage_tool::UsageTools,
    wiki::{
        Wiki, Writing, access, fold,
        tools::{ReadsAllowed, WikiTools},
        wiki_path,
    },
};

/// What other features give later.
#[derive(Default)]
struct Late {
    reads: RwLock<Option<Arc<dyn ReadsAllowed>>>,
    outside: RwLock<Option<Arc<dyn Outside>>>,
    uploads: RwLock<Option<Arc<dyn Uploads>>>,
}

/// Asks what the Inbox allows, once it is there.
struct LateReads(Arc<Late>);

impl ReadsAllowed for LateReads {
    fn allows(&self, ws: &Arc<Workspace>, state: &State, run: &Run, action: &str, path: &str) -> bool {
        let reads = self.0.reads.read().clone();
        reads.is_some_and(|reads| reads.allows(ws, state, run, action, path))
    }
}

/// Asks the features that know, once they are there, and answers what this crate can by itself.
struct LateOutside(Arc<Late>);

impl LateOutside {
    fn held(&self) -> Option<Arc<dyn Outside>> {
        self.0.outside.read().clone()
    }
}

impl Outside for LateOutside {
    fn member_file(&self, ws: &Workspace, state: &State, member: &str, real: &Path) -> bool {
        match self.held() {
            Some(outside) => outside.member_file(ws, state, member, real),
            None => Alone.member_file(ws, state, member, real),
        }
    }
    fn external_names(&self, ws: &Workspace, state: &State, chat: &Chat, bots: &[bk_state::Bot]) -> Vec<String> {
        self.held().map(|outside| outside.external_names(ws, state, chat, bots)).unwrap_or_default()
    }
    fn epic_progress(&self, ws: &Workspace, state: &State, epic: &Value) -> Option<Value> {
        self.held().and_then(|outside| outside.epic_progress(ws, state, epic))
    }
}

/// The wiki pages of a project, for the project screens (`projectPages` in `wiki.mjs`).
pub struct ProjectPages(pub Arc<Wiki>);

impl bk_projects::others::Wiki for ProjectPages {
    fn project_pages(&self, project: &Value, query: Option<&str>) -> Vec<Value> {
        let name = fold(js::trim(&js::string(project.at("name"))));
        let scan = self.0.scan();
        let pages: Vec<_> = scan.pages.values().filter(|page| !page.template).collect();
        // A page stands for the project when it is in projects/ and carries its name.
        let stands =
            |page: &crate::wiki::Page| page.path.get(..9).is_some_and(|start| start.eq_ignore_ascii_case("projects/")) && fold(js::trim(&page.title)) == name;
        let roots: Vec<&str> = pages.iter().filter(|page| stands(page)).map(|page| page.path.as_str()).collect();
        let folders: Vec<String> = roots.iter().map(|path| format!("{}/", js::slice(path, 0, js::len(path).saturating_sub(3)))).collect();
        let needle = fold(js::trim(query.unwrap_or("")));
        let mut found: Vec<_> = pages
            .into_iter()
            .filter(|page| {
                roots.contains(&page.path.as_str())
                    || page.links.iter().any(|target| roots.contains(&target.as_str()))
                    || folders.iter().any(|dir| page.path.starts_with(dir.as_str()))
            })
            .filter(|page| needle.is_empty() || fold(&format!("{} {}", page.title, page.content)).contains(&needle))
            .collect();
        found.sort_by(|a, b| {
            let (a_root, b_root) = (roots.contains(&a.path.as_str()), roots.contains(&b.path.as_str()));
            b_root.cmp(&a_root).then(b.updated_at.cmp(&a.updated_at))
        });
        found.into_iter().map(|page| json!({"path": page.path, "title": page.title, "summary": page.summary, "updatedAt": page.updated_at})).collect()
    }
}

/// Everything this crate keeps in a workspace.
pub struct Feature {
    wiki: Arc<Wiki>,
    howto: Arc<HowTo>,
    summaries: Arc<Summaries>,
    mentions: Arc<Mentions>,
    files: Arc<WorkspaceFiles>,
    exports: Arc<Exports>,
    late: Arc<Late>,
}

impl Feature {
    pub fn wiki(&self) -> &Arc<Wiki> {
        &self.wiki
    }
    pub fn summaries(&self) -> &Arc<Summaries> {
        &self.summaries
    }
    pub fn howto(&self) -> &Arc<HowTo> {
        &self.howto
    }
    pub fn mentions(&self) -> &Arc<Mentions> {
        &self.mentions
    }
    pub fn files(&self) -> &Arc<WorkspaceFiles> {
        &self.files
    }
    /// What `bk-projects` asks for as the wiki.
    pub fn project_pages(&self) -> Arc<dyn bk_projects::others::Wiki> {
        Arc::new(ProjectPages(self.wiki.clone()))
    }
    /// The phone link's uploads, for `savePastedFile`.
    pub fn set_uploads(&self, uploads: Arc<dyn Uploads>) {
        *self.late.uploads.write() = Some(uploads);
    }
    /// What the Inbox lets an outside agent's turn read of the wiki.
    pub fn set_reads_allowed(&self, reads: Arc<dyn ReadsAllowed>) {
        *self.late.reads.write() = Some(reads);
    }
    /// What the mentions ask of the tasks and the teamwork features.
    pub fn set_outside(&self, outside: Arc<dyn Outside>) {
        *self.late.outside.write() = Some(outside);
    }
    /// The window's layout of a wiki export as one document.
    pub fn set_wiki_layout(&self, layout: Arc<dyn WikiLayout>) {
        self.exports.hooks.write().wiki_layout = Some(layout);
    }
    /// The window's layout of the usage export.
    pub fn set_usage_layout(&self, layout: Arc<dyn UsageLayout>) {
        self.exports.hooks.write().usage_layout = Some(layout);
    }
    /// The providers' plans and limits, for the usage export.
    pub fn set_limits(&self, limits: Arc<dyn ProviderLimits>) {
        self.exports.hooks.write().limits = Some(limits);
    }
}

/// What a wiki call names: a path, or the words saying it is missing.
fn path_of(call: &Call, at: usize) -> Result<&str> {
    match call.args.text(at) {
        Some(path) => Ok(path),
        None => wiki_path(None).map(|_| ""),
    }
}

/// The record of the project a page stands for, as `page` shows it.
fn record_of(state: &State, page: &crate::wiki::Page) -> Option<Value> {
    access::records(state, page).first().map(access::Record::to_json)
}

/// One page with its text and the project it stands for (`wikiPage`).
pub fn page(ws: &Workspace, wiki: &Wiki, path: Option<&str>) -> Result<Value> {
    let state = ws.read();
    wiki.page(path, |page| record_of(&state, page))
}

/// A page for a project record that has none, filled with what the record holds (`createFor`).
pub fn create_for(ws: &Workspace, wiki: &Wiki, record: &Value) -> Result<Value> {
    if record.text("kind") != Some("project") {
        return Err(Error::new("Unknown record"));
    }
    let (name, description) = {
        let state = ws.read();
        let Some(project) = state.docs(Docs::Projects).iter().find(|project| project.at("id") == record.at("id") && record.has("id")) else {
            return Err(Error::new("That project no longer exists."));
        };
        (project.at("name").clone(), project.at("description").clone())
    };
    let mut extra = vec!["## From the project record".to_owned(), String::new()];
    if truthy(&description) {
        let text = js::string(&description);
        extra.push(format!("- {}", js::trim(&text.split(js::is_space).filter(|part| !part.is_empty()).collect::<Vec<_>>().join(" "))));
    }
    let extra = if extra.len() > 2 { extra.join("\n") } else { String::new() };
    Ok(wiki.create(Some("projects"), name.as_str(), "You", &extra)?.into())
}

/// A new page from `{ folder?, title }` (`createWikiPage`).
pub fn create_page(wiki: &Wiki, input: &Value) -> Result<Value> {
    let input = if input.is_object() { input } else { &Value::Null };
    Ok(wiki.create(input.filled("folder"), input.text("title"), "You", "")?.into())
}

/// Puts everything in the host. The wiki is opened in the workspace's folder, and what it needs of
/// the other features is looked up when it is asked.
pub fn install(ws: &Arc<Workspace>, registry: &mut Registry) -> Arc<Feature> {
    let late = Arc::new(Late::default());
    let weak: Weak<Workspace> = Arc::downgrade(ws);
    let wiki = Arc::new(Wiki::opened(ws.dir(), move || {
        if let Some(ws) = weak.upgrade() {
            ws.mark("wiki");
        }
    }));
    let howto = Arc::new(HowTo::new(ws.dir(), ws.version()));
    let summaries = Arc::new(Summaries::default());
    let mentions = Arc::new(Mentions::new(wiki.clone(), Arc::new(LateOutside(late.clone()))));
    let files = WorkspaceFiles::new(Settings::default());
    let exports = Arc::new(Exports::new(wiki.clone()));
    let feature = Arc::new(Feature {
        wiki: wiki.clone(),
        howto: howto.clone(),
        summaries: summaries.clone(),
        mentions: mentions.clone(),
        files: files.clone(),
        exports: exports.clone(),
        late: late.clone(),
    });

    ws.put_mentions(mentions.clone());
    ws.put_titles(Arc::new(Naming(summaries.clone())));
    ws.services.put::<dyn bk_projects::others::Wiki>(feature.project_pages());
    summaries.listen(ws);

    // What a bot is told, and what it can use.
    registry.says("wiki", |_| crate::wiki::tools::context().to_owned());
    registry.says("sessions", |_| format!("{}{}", search::context(), crate::howto::context()));
    registry.tools(Arc::new(WikiTools::new(wiki.clone(), Some(Arc::new(LateReads(late.clone()))))));
    registry.tools(Arc::new(SearchTools));
    registry.tools(Arc::new(HowToTools(howto.clone())));
    registry.tools(Arc::new(UsageTools));

    // What the apps are shown.
    let shown = wiki.clone();
    registry.show("wiki", &["wiki"], move |_, _| json!({"revision": shown.revision()}));

    // The wiki. Changes made here are the person's own.
    let w = wiki.clone();
    registry.work("wikiTree", move |call| {
        let projects = call.ws.read().docs(Docs::Projects).to_vec();
        Ok(w.tree(&projects))
    });
    let w = wiki.clone();
    registry.work("wikiPage", move |call| page(&call.ws, &w, call.args.text(0)));
    let w = wiki.clone();
    registry.work("saveWikiPage", move |call| {
        let path = path_of(call, 0)?;
        w.write(path, call.args.text(1), &Writing { base: call.args.text(2), ..Writing::default() })?;
        page(&call.ws, &w, Some(path))
    });
    let w = wiki.clone();
    registry.work("createWikiPage", move |call| create_page(&w, call.args.at(0)));
    let w = wiki.clone();
    registry.work("createWikiPageFor", move |call| create_for(&call.ws, &w, &request_of(call)));
    let w = wiki.clone();
    registry.work("createWikiFolder", move |call| {
        let input = request_of(call);
        Ok(w.create_folder(input.filled("parent"), input.text("name"), "You")?.into())
    });
    let w = wiki.clone();
    registry.work("moveWiki", move |call| Ok(w.move_to(path_of(call, 0)?, call.args.text(1), "You")?.into()));
    let w = wiki.clone();
    registry.work("deleteWiki", move |call| {
        w.remove(path_of(call, 0)?, "You")?;
        Ok(Value::Null)
    });
    let w = wiki.clone();
    registry.work("searchWiki", move |call| Ok(Value::Array(w.search(call.args.text(0), 30, |_, _| true)?)));
    let w = wiki.clone();
    registry
        .work("wikiHistory", move |call| Ok(Value::Array(w.history(call.args.text(0).unwrap_or_default()).iter().map(|version| version.to_json()).collect())));
    let w = wiki.clone();
    registry.work("wikiVersion", move |call| Ok(w.version(call.args.text(0), call.args.text(1))?.into()));
    let w = wiki.clone();
    registry.work("restoreWikiVersion", move |call| {
        let path = w.restore(call.args.text(0), call.args.text(1), "You")?;
        page(&call.ws, &w, Some(&path))
    });
    let w = wiki.clone();
    registry.work("wikiExportPlan", move |call| w.export_plan(&request_of(call)));
    let w = wiki.clone();
    registry.work("wikiExportPages", move |call| Ok(Value::Array(w.export_pages(call.args.at(0))?)));
    let e = exports.clone();
    registry.call("exportWiki", move |call| {
        let e = e.clone();
        async move { e.export_wiki(&call.ws, &request_of(&call)).await }
    });
    let e = exports.clone();
    registry.call("exportWikiFile", move |call| {
        let e = e.clone();
        async move { e.export_wiki_file(&call.ws, &request_of(&call)).await }
    });
    let e = exports.clone();
    registry.answer("revealWikiExport", move |call| e.reveal_export(&call.ws));
    let e = exports.clone();
    registry.call("revealWiki", move |call| {
        let e = e.clone();
        async move { e.reveal(&call.ws, call.args.at(0)).await }
    });

    // The usage exports.
    let e = exports.clone();
    registry.work("exportUsageText", move |call| e.usage_text(&call.ws, call.args.at(0), call.args.at(1)));
    let e = exports.clone();
    registry.call("exportUsageFile", move |call| {
        let e = e.clone();
        async move { e.usage_file_answer(&call.ws, call.args.at(0)).await }
    });
    let e = exports.clone();
    registry.call("usageExportHere", move |call| {
        let e = e.clone();
        async move { e.usage_here(&call.ws, call.args.at(0)).await }
    });
    let e = exports.clone();
    registry.call("saveUsageExport", move |call| {
        let e = e.clone();
        async move { e.save_usage(&call.ws, call.args.at(0)).await }
    });
    let e = exports.clone();
    registry.call("exportUsage", move |call| {
        let e = e.clone();
        async move { e.save_csv(&call.ws, call.args.at(0), call.args.at(1)).await }
    });

    // The "#" and "@" menus, and the names chats get.
    let m = mentions.clone();
    registry.work("mentionables", move |call| m.candidates(&call.ws, call.args.text(0), call.args.text(1).unwrap_or_default(), call.caller.member()));
    let s = summaries.clone();
    registry.call("regenerateChatTitle", move |call| {
        let s = s.clone();
        async move { Ok(s.regenerate(&call.ws, call.args.text(0).unwrap_or_default()).await?.into()) }
    });

    // The files of a chat's workspace.
    let f = files.clone();
    registry.call("files.places", move |call| {
        let f = f.clone();
        async move { f.places(&call.ws, call.args.at(0)).await }
    });
    let f = files.clone();
    registry.call("files.list", move |call| {
        let f = f.clone();
        async move { f.list(&call.ws, &request_of(&call)).await }
    });
    let f = files.clone();
    registry.call("files.find", move |call| {
        let f = f.clone();
        async move { f.find(&call.ws, &request_of(&call)).await }
    });

    // Files people paste.
    let l = late.clone();
    registry.call("savePastedFile", move |call| {
        let uploads = l.uploads.read().clone();
        async move {
            let saved = save_pasted_file(uploads.as_ref(), call.args.at(0), now_ms()).await?;
            let mut checked = validate_attachments(&Value::Array(vec![saved]))?;
            Ok(if checked.is_empty() { Value::Null } else { checked.remove(0) })
        }
    });
    registry.call("clipboardFiles", |call| async move {
        let mut found: Vec<Value> = Vec::new();
        for path in call.ws.host.copied_files().await {
            if let Ok(files) = validate_attachments(&json!([path.to_string_lossy()])) {
                found.extend(files);
            }
        }
        Ok(Value::Array(found))
    });

    feature
}
