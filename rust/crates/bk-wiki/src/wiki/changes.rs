//! The catalog and the log, the history of each page, and changing pages: writing, moving,
//! removing. Follows the middle of desktop/desktop/wiki.mjs.

use std::fs::{self, OpenOptions};
use std::io::Write as _;
use std::path::PathBuf;

use bk_base::{Error, Result, Value, js, json, now_ms, os::OpenOptionsExt as _, refuse};
use indexmap::IndexMap;

use super::text::{Titled, bare, clip, describe, dest, external, fold, link, named, outside_code, rel, replace_links, replace_wikilinks, resolve_target, slug};
use super::{
    Allowed, CHANGED, GUIDE, INDEX, KEEP_TRASH, KEEP_VERSIONS, LOG, LOG_HEAD, MAX_PAGES, PAGE_MAX, Page, Wiki, Writing, clock, day, hash, humanize,
    is_generated, is_template, page_path, remove_any, wiki_path,
};
use crate::{collate::compare, posix, rx::pattern};

/// One earlier version of a page.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Version {
    pub id: String,
    pub time: i64,
    pub by: String,
}

impl Version {
    pub fn to_json(&self) -> Value {
        json!({"id": self.id, "time": self.time, "by": self.by})
    }
}

impl Wiki {
    // ── catalog and log ─────────────────────────────────────────────────────────────────────────

    /// The catalog of pages, as index.md shows it. With `allowed`, only the pages that may be used.
    pub fn catalog(&self, allowed: Option<&Allowed<'_>>) -> String {
        let scan = self.scan();
        let shown: Vec<&Page> =
            scan.pages.values().filter(|page| !page.template && page.path != GUIDE && allowed.is_none_or(|allowed| allowed(page, &scan.pages))).collect();
        let mut lines: Vec<String> = vec![
            "# Wiki index".into(),
            String::new(),
            format!(
                "Every page in this wiki, by section. Botkins keeps this page up to date. [How this wiki works]({GUIDE}) explains the sections and the rules for pages."
            ),
        ];
        let group = |lines: &mut Vec<String>, heading: &str, mut list: Vec<&Page>| {
            lines.push(String::new());
            lines.push(format!("## {heading}"));
            lines.push(String::new());
            if list.is_empty() {
                lines.push("No pages yet.".into());
            }
            list.sort_by(|a, b| compare(&a.title, &b.title));
            for page in list {
                lines.push(format!(
                    "- {}{}",
                    link(&page.path, Some(&page.title)),
                    if page.summary.is_empty() { String::new() } else { format!(": {}", page.summary) }
                ));
            }
        };
        let top: Vec<&Page> = shown.iter().copied().filter(|page| !page.path.contains('/')).collect();
        if !top.is_empty() {
            group(&mut lines, "General", top);
        }
        for folder in scan.folders.iter().filter(|folder| !folder.contains('/')) {
            let inside: Vec<&Page> = shown.iter().copied().filter(|page| page.path.starts_with(&format!("{folder}/"))).collect();
            group(&mut lines, &format!("{} (`{folder}/`)", humanize(folder)), inside);
        }
        lines.join("\n") + "\n"
    }

    pub(super) fn reindex(&self) -> Result<()> {
        let text = self.catalog(None);
        if self.text(INDEX).as_deref() != Some(text.as_str()) {
            self.put(INDEX, &text)?;
        }
        Ok(())
    }

    /// Adds a line to log.md under today's date, newest first.
    fn log(&self, by: &str, what: &str) -> Result<()> {
        pattern!(THREE_BREAKS, r"\n{3,}");
        let old = self.text(LOG).unwrap_or_else(|| LOG_HEAD.to_owned()).replace("\r\n", "\n");
        let start = old.find("\n## ");
        let intro = match start {
            None => format!("{}\n", js::trim_end(&old)),
            Some(start) => old[..=start].to_owned(),
        };
        let rest = start.map_or("", |start| &old[start + 1..]);
        let now = now_ms();
        let today = format!("## {}", day(now));
        let entry = format!("- {} · {by} {what}", clock(now));
        let rest = match rest.strip_prefix(&format!("{today}\n")) {
            Some(after) => format!("{today}\n\n{entry}\n{}", after.strip_prefix('\n').unwrap_or(after)),
            None => format!("{today}\n\n{entry}\n\n{rest}"),
        };
        // The log keeps its most recent 2,000 lines.
        let whole = THREE_BREAKS.replace_all(&format!("{intro}\n{rest}"), "\n\n").into_owned();
        let lines: Vec<&str> = whole.split('\n').take(2000).collect();
        self.put(LOG, &format!("{}\n", js::trim_end(&lines.join("\n"))))
    }

    /// Something was changed: the catalog and the log follow, and whoever shows the wiki is told.
    pub(super) fn changed(&self, by: &str, what: &str) {
        self.revision.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        if let Err(error) = self.reindex().and_then(|()| self.log(by, what)) {
            tracing::error!("Wiki log: {error}");
        }
        (self.changed)();
    }

    // ── history ─────────────────────────────────────────────────────────────────────────────────

    fn history_dir(&self, path: &str) -> PathBuf {
        let mut dir = self.root.join(".history");
        dir.extend(path.split('/'));
        dir
    }

    /// Earlier versions of a page, newest first. Each is the page as it was until `by` changed it
    /// at `time`.
    pub fn history(&self, path: &str) -> Vec<Version> {
        pattern!(NAME, r"^([0-9]{13})-(@.*)\.md$");
        let Ok(path) = self.page_at(Some(path)) else { return Vec::new() };
        let Ok(read) = fs::read_dir(self.history_dir(&path)) else { return Vec::new() };
        // Node gives a folder's names in byte order, and versions of one millisecond keep it. Linux has no order of its own.
        let mut names: Vec<String> = read.flatten().map(|entry| entry.file_name().to_string_lossy().into_owned()).collect();
        names.sort_unstable();
        let mut versions: Vec<Version> = names
            .into_iter()
            .filter_map(|name| {
                let found = NAME.captures(&name)?;
                let by = found[2].replace('-', " ");
                Some(Version { id: name[..name.len() - 3].to_owned(), time: found[1].parse().ok()?, by: if by.is_empty() { "You".into() } else { by } })
            })
            .collect();
        versions.sort_by_key(|version| std::cmp::Reverse(version.time));
        versions
    }

    /// The text of an earlier version.
    pub fn version(&self, path: Option<&str>, id: Option<&str>) -> Result<String> {
        pattern!(ID, r"^[0-9]{13}-[0-9A-Za-z_-]*$");
        let Some(id) = id.filter(|id| ID.is_match(id)) else { refuse!("Unknown version") };
        let path = self.page_at(path)?;
        fs::read_to_string(self.history_dir(&path).join(format!("{id}.md"))).map_err(|_| Error::new("That version is no longer kept."))
    }

    /// Keeps a page's text as it was before `by` changed it.
    fn keep(&self, path: &str, text: &str, by: &str) -> Result<()> {
        pattern!(OTHER, r"[^0-9A-Za-z_]+");
        let dir = self.own(&self.history_dir(path))?;
        let mut time = now_ms();
        let tail = {
            let cleaned = OTHER.replace_all(by, "-").into_owned();
            let trimmed = cleaned.strip_prefix('-').unwrap_or(&cleaned);
            js::head(trimmed.strip_suffix('-').unwrap_or(trimmed), 40).to_owned()
        };
        let name = |time: i64| dir.join(format!("{time}-{tail}.md"));
        while name(time).exists() {
            time += 1;
        }
        let mut out = OpenOptions::new().write(true).create_new(true).mode(0o600).open(name(time))?;
        out.write_all(text.as_bytes())?;
        drop(out);
        for old in self.history(path).into_iter().skip(KEEP_VERSIONS) {
            let _ = fs::remove_file(dir.join(format!("{}.md", old.id)));
        }
        Ok(())
    }

    /// Puts an earlier version back, as a new change.
    pub fn restore(&self, path: Option<&str>, id: Option<&str>, by: &str) -> Result<String> {
        let path = self.page_at(path)?;
        let text = self.version(Some(&path), id)?;
        let when = id.and_then(|id| js::head(id, 13).parse::<i64>().ok()).unwrap_or(0);
        self.write(
            &path,
            Some(&text),
            &Writing { by: Some(by), note: Some(&format!("restored the version from {} {}", day(when), clock(when))), ..Writing::default() },
        )?;
        Ok(path)
    }

    // ── changing ────────────────────────────────────────────────────────────────────────────────

    /// "[[Acme]]" and "[[projects/website|the website]]" become ordinary links, which every
    /// Markdown editor keeps.
    fn plain_links(&self, content: &str, pages: &IndexMap<String, Page>) -> String {
        let list: Vec<Titled> = pages.values().filter(|page| !page.template).map(|page| Titled { path: &page.path, title: &page.title }).collect();
        outside_code(content, |text| {
            replace_wikilinks(text, |found| {
                let wanted = js::trim(&found[1]);
                let page = named(&list, wanted);
                let path = match page {
                    Some(page) => page.path.to_owned(),
                    None => format!(
                        "{}.md",
                        wanted
                            .split('/')
                            .map(|part| Some(slug(part)).filter(|part| !part.is_empty()).unwrap_or_else(|| "page".into()))
                            .collect::<Vec<_>>()
                            .join("/")
                    ),
                };
                let label = js::trim(found.get(2).map_or_else(|| page.map_or(wanted, |page| page.title), |label| label.as_str()));
                link(&path, Some(label))
            })
        })
    }

    /// Creates a page or replaces its text. Gives the page's path.
    pub fn write(&self, path: &str, content: Option<&str>, options: &Writing) -> Result<String> {
        pattern!(LINEBREAKS, r"\r\n?");
        let path = self.page_at(Some(path))?;
        if is_generated(&path) {
            refuse!("Botkins keeps {path} itself. Change the pages and it follows.");
        }
        let Some(content) = content.filter(|content| !js::trim(content).is_empty()) else { refuse!("A page needs some text. To remove a page, delete it.") };
        if js::len(content) > PAGE_MAX {
            refuse!("A page holds up to {} characters. Split this one into several pages.", js::grouped(PAGE_MAX as f64));
        }
        let scan = self.scan();
        let before = self.text(&path);
        if let (Some(base), Some(before)) = (options.base, &before)
            && hash(before) != base
        {
            return Err(Error::new(CHANGED));
        }
        // Links are stored relative to the page, however they were written.
        let plain = self.plain_links(&LINEBREAKS.replace_all(content, "\n"), &scan.pages);
        let text = format!("{}\n", js::trim_end(&self.relink(&plain, &path, &|other| scan.lookup(other), &IndexMap::new(), &path)));
        if before.as_deref() == Some(text.as_str()) {
            return Ok(path);
        }
        if let Some(check) = options.check {
            check(&path, &text)?;
        }
        if before.is_none() && !scan.pages.contains_key(&path) && scan.pages.len() >= MAX_PAGES {
            refuse!("The wiki is full.");
        }
        let by = options.by();
        if let Some(before) = &before {
            self.keep(&path, before, by)?;
        }
        self.put(&path, &text)?;
        let (title, _) = describe(&path, &text);
        let note = match options.note.filter(|note| !note.is_empty()) {
            Some(note) => format!(": {}", clip(&js::one_line(note), 200)),
            None => String::new(),
        };
        self.changed(by, &format!("{} {}{note}", if before.is_none() { "created" } else { "updated" }, link(&path, Some(&title))));
        Ok(path)
    }

    /// A page's text with the one place `find` appears replaced.
    pub fn edited(&self, path: &str, find: Option<&str>, replace: Option<&str>) -> Result<String> {
        let page = self.page_at(Some(path))?;
        let Some(before) = self.text(&page) else { refuse!("There is no wiki page at {path}. Use wiki_write to create it.") };
        let Some(find) = find.filter(|find| !find.is_empty()) else { refuse!("Give the text to find, copied exactly from the page.") };
        let Some(replace) = replace else { refuse!("Give the text to put in its place.") };
        let count = before.matches(find).count();
        if count == 0 {
            refuse!("That text isn't on the page. Read the page again and copy the text exactly.");
        }
        if count > 1 {
            refuse!("That text appears {count} times. Include more of the surrounding text so it matches one place.");
        }
        Ok(before.replacen(find, replace, 1))
    }

    /// Replaces the one place `find` appears in a page.
    pub fn edit(&self, path: &str, find: Option<&str>, replace: Option<&str>, options: &Writing) -> Result<String> {
        let text = self.edited(path, find, replace)?;
        self.write(path, Some(&text), options)
    }

    /// A new page in a folder, from the folder's template. Gives its path.
    pub fn create(&self, folder: Option<&str>, title: Option<&str>, by: &str, extra: &str) -> Result<String> {
        pattern!(HEADED, r"(?m)^#@s+@S");
        let Some(title) = title.filter(|title| !js::trim(title).is_empty() && js::len(title) <= 120) else {
            refuse!("Give the page a title of up to 120 characters.")
        };
        let title = js::one_line(title);
        let folder = match folder.filter(|folder| !folder.is_empty()) {
            Some(folder) => self.at(Some(folder))?,
            None => String::new(),
        };
        let name = Some(slug(&title)).filter(|name| !name.is_empty()).unwrap_or_else(|| "page".into());
        let prefix = if folder.is_empty() { String::new() } else { format!("{folder}/") };
        let mut path = format!("{prefix}{name}.md");
        let mut n = 2;
        while self.text(&path).is_some() {
            path = format!("{prefix}{name}-{n}.md");
            n += 1;
        }
        let template = if folder.is_empty() { None } else { self.text(&format!("{folder}/_template.md")) }
            .filter(|template| !template.is_empty())
            .unwrap_or_else(|| "# {{title}}\n".into());
        let mut text = template.replace("{{title}}", &title).replace("{{date}}", &day(now_ms()));
        if !HEADED.is_match(&text) {
            text = format!("# {title}\n\n{text}");
        }
        let body = format!("{}{}\n", js::trim_end(&text), if extra.is_empty() { String::new() } else { format!("\n\n{extra}") });
        self.write(&path, Some(&body), &Writing { by: Some(by), ..Writing::default() })
    }

    /// A new section or sub-folder. Gives its path.
    pub fn create_folder(&self, parent: Option<&str>, name: Option<&str>, by: &str) -> Result<String> {
        let Some(name) = name.filter(|name| !slug(name).is_empty()) else { refuse!("Give the section a name.") };
        let parent = match parent.filter(|parent| !parent.is_empty()) {
            Some(parent) => format!("{}/", self.at(Some(parent))?),
            None => String::new(),
        };
        let path = wiki_path(Some(&format!("{parent}{}", slug(name))))?;
        let file = self.file(&path)?;
        if file.exists() {
            refuse!("There is already a section named {} there.", humanize(&slug(name)));
        }
        fs::create_dir_all(&file)?;
        self.changed(by, &format!("added the section {} (`{path}/`)", humanize(&posix::basename(&path))));
        Ok(path)
    }

    /// A page's text with every link to an existing page written the way the files see it. `from`
    /// is where the page is read from and `to` where it will be; `map` is old path → new path for
    /// pages that are moving.
    pub fn relink(&self, content: &str, from: &str, lookup: &dyn Fn(&str) -> Option<String>, map: &IndexMap<String, String>, to: &str) -> String {
        outside_code(content, |text| {
            replace_links(text, |found| {
                let whole = found[0].to_owned();
                let target = bare(&found[3]);
                if !found[1].is_empty() || external(target) {
                    return whole;
                }
                let Some(hit) = resolve_target(from, target, lookup).filter(|hit| hit.exists) else { return whole };
                let anchor = target.find('#').map_or("", |at| &target[at..]);
                let moved = map.get(&hit.path).unwrap_or(&hit.path);
                format!("[{}]({}{})", &found[2], dest(&format!("{}{anchor}", rel(to, moved))), found.get(4).map_or("", |tail| tail.as_str()))
            })
        })
    }

    /// Moves or renames a page or a folder. Links to the moved pages follow. Gives the new path.
    pub fn move_to(&self, from: &str, to: Option<&str>, by: &str) -> Result<String> {
        let from = self.at(Some(from))?;
        let source = self.file(&from)?;
        let Ok(info) = fs::metadata(&source) else { refuse!("There is nothing in the wiki at {from}.") };
        let folder = info.is_dir();
        let mut to = if folder { wiki_path(to)? } else { page_path(to)? };
        // A new name in an existing folder keeps that folder's spelling. Only the letter case of the moved item may change.
        if fold(&to) != fold(&from) {
            to = self.canon(&to);
        }
        for fixed in [GUIDE, INDEX, LOG] {
            if fold(&to) == fold(fixed) {
                to = fixed.to_owned();
            }
        }
        if !folder && !from.to_lowercase().ends_with(".md") {
            refuse!("Only pages and sections can be moved.");
        }
        if [&from, &to].iter().any(|path| **path == GUIDE || is_generated(path)) {
            refuse!("The guide, the index and the log stay where they are.");
        }
        if from == to {
            return Ok(to);
        }
        if folder && format!("{to}/").starts_with(&format!("{from}/")) {
            refuse!("A section can't be moved into itself.");
        }
        let recase = fold(&to) == fold(&from);
        let target = if recase {
            let mut path = self.root.clone();
            path.extend(to.split('/'));
            path
        } else {
            self.file(&to)?
        };
        if !recase && target.exists() {
            refuse!("There is already something at {to}. Choose another name.");
        }
        let scan = self.scan();
        let mut map: IndexMap<String, String> = IndexMap::new();
        for path in scan.pages.keys() {
            if *path == from {
                map.insert(path.clone(), to.clone());
            } else if folder && path.starts_with(&format!("{from}/")) {
                map.insert(path.clone(), format!("{to}{}", &path[from.len()..]));
            }
        }
        let lookup = |path: &str| scan.lookup(path);
        if let Some(parent) = target.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::rename(&source, &target)?;
        // A page's earlier versions move with it.
        let history = self.history_dir(&from);
        if history.exists() {
            let moved = (|| -> Result<()> {
                if let Some(parent) = self.history_dir(&to).parent() {
                    self.own(parent)?;
                }
                fs::rename(&history, self.history_dir(&to))?;
                Ok(())
            })();
            if let Err(error) = moved {
                tracing::error!("Wiki history: {error}");
            }
        }
        let mut touched = 0;
        for (path, page) in &scan.pages {
            // Only the pages that moved, and the pages that link to one, are rewritten.
            if !map.contains_key(path) && !page.links.iter().any(|link| map.contains_key(link)) {
                continue;
            }
            let new_path = map.get(path).unwrap_or(path);
            let next = self.relink(&page.content, path, &lookup, &map, new_path);
            if next == *page.content {
                continue;
            }
            // The page as it was is kept, like any other change to it.
            self.keep(new_path, &page.content, by)?;
            self.put(new_path, &next)?;
            if !map.contains_key(path) {
                touched += 1;
            }
        }
        let what = if folder {
            format!("moved the section `{from}/` to `{to}/`")
        } else {
            format!("moved `{from}` to {}", link(&to, scan.pages.get(&from).map(|page| page.title.as_str())))
        };
        let links = if touched > 0 { format!(" (links in {touched} {} updated)", if touched == 1 { "page" } else { "pages" }) } else { String::new() };
        self.changed(by, &format!("{what}{links}"));
        Ok(to)
    }

    /// Removes a page or a folder. It is kept in .trash, outside the wiki's pages.
    pub fn remove(&self, path: &str, by: &str) -> Result<()> {
        let path = self.at(Some(path))?;
        if path == GUIDE || is_generated(&path) {
            refuse!("The guide, the index and the log can't be removed.");
        }
        let source = self.file(&path)?;
        let Ok(info) = fs::metadata(&source) else { refuse!("There is nothing in the wiki at {path}.") };
        if !info.is_dir() && !path.to_lowercase().ends_with(".md") {
            refuse!("Only pages and sections can be removed.");
        }
        let scan = self.scan();
        let count = scan.pages.keys().filter(|page| **page == path || page.starts_with(&format!("{path}/"))).filter(|page| !is_template(page)).count();
        let trash = self.own(&self.root.join(".trash"))?;
        let stamp = now_ms().to_string();
        let mut kept = trash.join(&stamp);
        kept.extend(path.split('/'));
        if let Some(parent) = kept.parent() {
            fs::create_dir_all(parent)?;
        }
        fs::rename(&source, &kept)?;
        // Its earlier versions go with it, so a new page made at this path later starts with no history.
        let history = self.history_dir(&path);
        if history.exists() {
            let moved = (|| -> Result<()> {
                let mut there = trash.join(&stamp).join(".history");
                there.extend(path.split('/'));
                if let Some(parent) = there.parent() {
                    fs::create_dir_all(parent)?;
                }
                fs::rename(&history, there)?;
                Ok(())
            })();
            if let Err(error) = moved {
                tracing::error!("Wiki history: {error}");
            }
        }
        if let Ok(read) = fs::read_dir(&trash) {
            let mut names: Vec<String> = read.flatten().map(|entry| entry.file_name().to_string_lossy().into_owned()).collect();
            names.sort();
            names.reverse();
            for old in names.into_iter().skip(KEEP_TRASH) {
                remove_any(&trash.join(old));
            }
        }
        let what = if info.is_dir() {
            format!(
                "removed the section `{path}/`{}",
                if count > 0 { format!(" and its {count} {}", if count == 1 { "page" } else { "pages" }) } else { String::new() }
            )
        } else {
            format!("removed “{}” (`{path}`)", scan.pages.get(&path).map_or(path.as_str(), |page| page.title.as_str()))
        };
        self.changed(by, &what);
        Ok(())
    }
}
