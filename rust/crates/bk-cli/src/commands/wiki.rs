//! The commands of `desktop/cli/commands/wiki.mjs`.

use crate::args::Opt;
use crate::tree::Node;
use crate::{
    context::Context,
    input::{confirm, edit, read_all},
    jsv::{self, at, get, items, show},
    output::{CliError, Exit, Result, ago_now, table, usage},
    paths::resolve,
    shared::{node_error, read_text, safe, shell_word},
};
use base64::{
    Engine, alphabet,
    engine::{DecodePaddingMode, GeneralPurpose, GeneralPurposeConfig},
};
use bk_base::{Map, Value, js, json};
use std::{
    fs,
    io::Write,
    os::unix::fs::OpenOptionsExt,
    path::{Path, PathBuf},
};

/// The commands of `cli/commands/wiki.mjs`.
pub fn commands() -> Vec<(&'static str, Node)> {
    vec![
        ("wiki", Node::group("Read and write the wiki: the pages that you and your bots keep", vec![
                ("tree", Node::leaf("List the sections and pages", "botkins wiki tree", wiki_tree)),
                ("show", Node::leaf("Print one page's text, as it is", "botkins wiki show <page>", wiki_show)
                    .details("The text goes to standard output and nothing else does, so `botkins wiki show notes > notes.md` gets the page. A note about the page, with its revision, goes to standard error. With --json the answer is the page: its text (`content`), its revision (`base`), its links and its backlinks.")),
                ("search", Node::leaf("Find the pages that hold all of some words", "botkins wiki search <word>…", wiki_search)
                    .details("A page matches when every word is in its title, its path or its text. The best 30 come first.")
                    .arguments(json!([{"name":"word","required":true,"many":true}]))),
                ("add", Node::leaf("Add a page: from a text, from the section's template, or for a project", "botkins wiki add [<title>…] [--folder <section>] [--file <path>] [--for <project>]", wiki_add)
                    .options(vec![Opt::text("folder", "section", "The section to add the page to (its path). Left out, the page is at the top"), Opt::text("file", "path", "Read the text from this file. \"-\" reads standard input"), Opt::text("for", "project", "Add the page for a project (its name or id). It starts from the project's record and takes its title from the project")])
                    .details("The page's file name comes from its title. Without --file the page starts from the section's template. With --file <path> (or --file - for standard input) the text of the file is the page. Make the section first with `botkins wiki add-folder`.")
                    .arguments(json!([{"name":"title","required":false,"many":true}]))),
                ("add-folder", Node::leaf("Add a section", "botkins wiki add-folder <name>… [--in <section>]", wiki_add_folder)
                    .options(vec![Opt::text("in", "section", "The section to add it to (its path). Left out, it is at the top")])
                    .details("The folder's name comes from the name: lower case, with dashes.")
                    .arguments(json!([{"name":"name","required":true,"many":true}]))),
                ("save", Node::leaf("Replace a page's text", "botkins wiki save <page> [--file <path>] [--base <revision>]", wiki_save)
                    .options(vec![Opt::text("file", "path", "Read the text from this file. \"-\" reads standard input"), Opt::text("base", "revision", "The revision of the text that you started from (`base` in `wiki show --json`). A page that changed since is not overwritten")])
                    .details("The new text comes from --file <path>, or from standard input with --file -. At a terminal with no --file, your editor opens with the page. The app keeps the text that the page had as an earlier version (`botkins wiki history`), so a save can be undone with `botkins wiki restore`.\n\nWith --base <revision> the save fails when someone changed the page after you read it. The refusal says to read the page again: `botkins wiki show <page> --json` has the current revision as `base`, and `botkins wiki show <page>` prints it on standard error. The editor form always checks.")),
                ("move", Node::leaf("Move or rename a page or a section", "botkins wiki move <page or section> <new path>", wiki_move)
                    .details("Give the whole new path, such as projects/new-name.md for a page, or archive/old for a section. The links to the page in other pages follow it.")
                    .arguments(json!([{"name":"from","required":true},{"name":"to","required":true}]))),
                ("remove", Node::leaf("Remove a page, or a section with its pages", "botkins wiki remove <page or section> [--yes]", wiki_remove)
                    .options(vec![Opt::flag("yes", "Don't ask first")])
                    .details("The app keeps what it removes in the `.trash` folder inside the wiki's folder, with the page's earlier versions. No command brings it back: copy it out of that folder. A page that Botkins keeps itself (the index and the log) is not removed.")
                    .arguments(json!([{"name":"item","required":true}]))),
                ("history", Node::leaf("List a page's earlier versions", "botkins wiki history <page>", wiki_history)),
                ("version", Node::leaf("Print the text of an earlier version, as it is", "botkins wiki version <page> <version>", wiki_version)
                    .details("The version is its id from `botkins wiki history`, or the start of the id. The text goes to standard output as it is. With --json the answer has the text, the time and who changed the page.")
                    .arguments(json!([{"name":"page","required":true},{"name":"version","required":true}]))),
                ("restore", Node::leaf("Put an earlier version of a page back", "botkins wiki restore <page> <version> [--yes]", wiki_restore)
                    .options(vec![Opt::flag("yes", "Don't ask first")])
                    .details("The text that the page has now is kept as an earlier version, so a restore can be undone.")
                    .arguments(json!([{"name":"page","required":true},{"name":"version","required":true}]))),
                ("export", Node::leaf("Write pages to a file: a zip of Markdown files, or one web page", "botkins wiki export [<page>] [--scope all|page|project] [--format zip|html] [--output <path>] [--list] [--yes]", wiki_export)
                    .options(vec![Opt::text("scope", "scope", "all (the whole wiki, the default with no page), page (the page and the pages that link with it, the default with a page), or project (two steps of links out)"), Opt::text("format", "format", "zip (Markdown files, the default) or html (one web page)"), Opt::text("output", "path", "The file to write, or a folder to write it in. It is written on this computer"), Opt::flag("list", "Only list the pages that the export would hold. Write nothing"), Opt::flag("yes", "Don't ask first")])
                    .details("The window's save dialog is not used: the command writes the file where --output says. A PDF is laid out by the app's window, so it is not offered here: export html, and print that to PDF in a browser. A file that is there already is replaced only with --yes (or when you say yes at a terminal). The export is also kept among the artifacts of the first bot, as it is for a phone.")
                    .arguments(json!([{"name":"page","required":false}]))),
            ])
                .details("The wiki is a set of Markdown pages in sections. A page is named by its path as `botkins wiki tree` prints it, such as projects/website.md (the .md may be left off), or by its title when only one page has it. The app keeps earlier versions of a page (`botkins wiki history`).\n\nA page's text is a person's or a bot's text. `wiki show` and `wiki version` print it as it is, so that a pipe gets the page and nothing else: a terminal that shows it can be moved or changed by what it holds. The titles that the other commands print are made safe. `--json` has every value as it is.")),
    ]
}

fn words(context: &Context, what: &str) -> Result<String> {
    if context.args.is_empty() {
        return Err(usage(what));
    }
    Ok(context.args.join(" "))
}

/// A file's text, or standard input for "-".
fn text_from(context: &mut Context, path: &str) -> Result<String> {
    if path == "-" {
        return read_all(context);
    }
    read_text(path).map_err(|why| CliError::new(format!("The file {path} can't be read: {why}")))
}

/// The page as a word of a command that Botkins prints for someone to run.
fn page(path: Option<&Value>) -> String {
    shell_word(&show(path), "<the page>")
}

/// One line that says a page: its path and its title.
fn named(item: &Value) -> String {
    let title = get(item, "title");
    let extra = if jsv::yes(title) && title != get(item, "path") { format!(" ({})", jsv::safe(title)) } else { String::new() };
    format!("{}{extra}", jsv::safe(get(item, "path")))
}

/// A yes for a change that is hard to undo. With no terminal the sentence says on standard error what the yes is for, and
/// --yes has to give it.
fn may_do(context: &mut Context, statement: &str, question: &str) -> Result<bool> {
    if !context.flag("yes") && (!context.stdin.is_tty() || context.json) {
        context.err(statement);
    }
    confirm(context, question)
}

/// The plain tree: one row for each section and page, with its whole path, which is the name that every command takes.
fn tree_text(tree: &Value) -> String {
    let pages = items(get(tree, "pages"));
    let pages_in =
        |path: &str| pages.iter().filter(|item| !jsv::yes(get(item, "template")) && show(get(item, "path")).starts_with(&format!("{path}/"))).count();
    let mut rows: Vec<(String, String, String)> = Vec::new();
    for folder in items(get(tree, "folders")) {
        let path = show(Some(folder));
        let count = pages_in(&path);
        rows.push((format!("{path}/"), format!("(section, {count}{})", if count == 1 { " page" } else { " pages" }), path));
    }
    for item in pages {
        let title = format!("{}{}", show(get(item, "title")), if jsv::yes(get(item, "template")) { " (template)" } else { "" });
        let path = show(get(item, "path"));
        rows.push((path.clone(), title, path));
    }
    // A section comes before its pages: "\0" sorts before every other character of a name.
    rows.sort_by_key(|(_, _, key)| key.split('/').collect::<Vec<_>>().join("\0").encode_utf16().collect::<Vec<u16>>());
    let mut lines = vec![if rows.is_empty() {
        "The wiki has no pages yet. Add one with `botkins wiki add`.".to_owned()
    } else {
        let cells: Vec<Vec<String>> = rows.iter().map(|(path, title, _)| vec![safe(path), safe(title)]).collect();
        table(&["PATH", "TITLE"], &cells)
    }];
    let missing = items(at(tree, &["suggested", "projects"]));
    if !missing.is_empty() {
        lines.push(String::new());
        let names: Vec<String> = missing.iter().map(|project| jsv::safe(get(project, "name"))).collect();
        lines.push(format!("Projects with no page yet: {}. Make one with `botkins wiki add --for <project>`.", names.join(", ")));
    }
    lines.join("\n")
}

fn wiki_tree(context: &mut Context) -> Result<i32> {
    let tree = context.call("wiki.tree", [])?;
    context.print_with(&tree, tree_text);
    Ok(0)
}

fn wiki_show(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("Name the page (its path or title)."));
    }
    let found = context.call("wiki.page", [json!(context.args[0])])?;
    if context.json {
        context.print(&found, None::<String>);
        return Ok(0);
    }
    context.stdout.write(&show(get(&found, "content")));
    let versions = get(&found, "versions");
    let earlier = if jsv::yes(versions) {
        format!(", {}{}", show(versions), if versions == Some(&json!(1)) { " earlier version" } else { " earlier versions" })
    } else {
        String::new()
    };
    context.note(&format!("{}, revision {}{earlier}.", named(&found), show(get(&found, "base"))));
    Ok(0)
}

fn wiki_search(context: &mut Context) -> Result<i32> {
    let query = words(context, "Give some words to search for.")?;
    let hits = context.call("wiki.search", [json!(query)])?;
    context.print_with(&hits, |hits| {
        let list = items(Some(hits));
        if list.is_empty() {
            return "No page has all of those words.".to_owned();
        }
        list.iter()
            .map(|hit| {
                let snippet = if jsv::yes(get(hit, "snippet")) { format!("\n    {}", jsv::safe(get(hit, "snippet"))) } else { String::new() };
                format!("{}   {}{snippet}", jsv::safe(get(hit, "path")), jsv::safe(get(hit, "title")))
            })
            .collect::<Vec<_>>()
            .join("\n")
    });
    Ok(0)
}

fn wiki_add(context: &mut Context) -> Result<i32> {
    let folder = context.opt("folder").map(str::to_owned);
    let file = context.opt("file").map(str::to_owned);
    let project = context.opt("for").map(str::to_owned);
    let mut data = Map::new();
    if let Some(project) = project {
        if !context.args.is_empty() || folder.is_some() || file.is_some() {
            return Err(usage("A page for a project takes its title and its place from the project. Give only --for <project>."));
        }
        data.insert("for".into(), json!(project));
    } else {
        data.insert("title".into(), json!(words(context, "Give the page a title, or --for <project>.")?));
        if let Some(folder) = folder {
            data.insert("folder".into(), json!(folder));
        }
        if let Some(file) = file {
            data.insert("text".into(), json!(text_from(context, &file)?));
        }
    }
    let added = context.call("wiki.add", [Value::Object(data)])?;
    context.print_with(&added, |added| {
        format!(
            "Added {}. Read it with `botkins wiki show {}`, and change it with `botkins wiki save {} --file <path>`.",
            named(added),
            page(get(added, "path")),
            page(get(added, "path"))
        )
    });
    Ok(0)
}

fn wiki_add_folder(context: &mut Context) -> Result<i32> {
    let mut data = Map::new();
    data.insert("name".into(), json!(words(context, "Give the section a name.")?));
    if let Some(parent) = context.opt("in") {
        data.insert("parent".into(), json!(parent));
    }
    let added = context.call("wiki.addFolder", [Value::Object(data)])?;
    context.print_with(&added, |added| format!("Added the section {}/.", jsv::safe(get(added, "path"))));
    Ok(0)
}

fn wiki_save(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("Name the page (its path or title)."));
    }
    let reference = context.args[0].clone();
    let file = context.opt("file").map(str::to_owned);
    let mut base: Option<Value> = context.opt("base").map(|base| json!(base));
    let content;
    if let Some(file) = file {
        content = text_from(context, &file)?;
    } else {
        if !context.stdin.is_tty() || context.json {
            return Err(usage("With no terminal the new text comes from a file. Give --file <path>, or --file - to read standard input."));
        }
        let current = context.call("wiki.page", [json!(reference)])?;
        let name = show(get(&current, "path"));
        let before = show(get(&current, "content"));
        content = edit(context, &before, Path::new(&name).file_name().and_then(|name| name.to_str()).unwrap_or(&name))?;
        if base.is_none() {
            base = get(&current, "base").cloned();
        }
        if content == before {
            let result = json!({"path": get(&current, "path"), "title": get(&current, "title"), "base": get(&current, "base"), "changed": false});
            context.print(&result, "Nothing changed.");
            return Ok(0);
        }
    }
    let mut args = vec![json!(reference), json!(content)];
    args.extend(base);
    let saved = match context.call_with("wiki.save", args) {
        Ok(saved) => saved,
        Err(error) if error.is("CHANGED") => {
            return Err(CliError::coded(
                format!(
                    "{} Nothing was saved. Read the page again, which gives its current revision (`botkins wiki show {} --json` has it as `base`, and the plain form prints it on standard error), put your change into the new text, and save again with that revision.",
                    error.message,
                    shell_word(&reference, "<the page>")
                ),
                "CHANGED",
            ));
        }
        Err(error) => return Err(error),
    };
    context.print_with(&saved, |done| {
        if jsv::yes(get(done, "changed")) {
            format!("Saved {}. The earlier text is kept: `botkins wiki history {}`.", named(done), page(get(done, "path")))
        } else {
            format!("{} already has that text.", named(done))
        }
    });
    Ok(0)
}

fn wiki_move(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage("Name the page or section, and its new path."));
    }
    let moved = context.call("wiki.move", [json!(context.args[0]), json!(context.args[1])])?;
    context.print_with(&moved, |moved| {
        if get(moved, "from") == get(moved, "to") {
            format!("{} is there already.", jsv::safe(get(moved, "to")))
        } else {
            format!("Moved {} to {}. The links to it follow.", jsv::safe(get(moved, "from")), jsv::safe(get(moved, "to")))
        }
    });
    Ok(0)
}

fn wiki_remove(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("Name the page or section (its path or title)."));
    }
    let item = context.call("wiki.find", [json!(context.args[0])])?;
    let what = if get(&item, "kind") == Some(&json!("section")) {
        let pages = get(&item, "pages");
        format!("the section {}/ and its {}{}", jsv::safe(get(&item, "path")), show(pages), if pages == Some(&json!(1)) { " page" } else { " pages" })
    } else {
        format!("the page {}", named(&item))
    };
    if !may_do(context, &format!("This removes {what}."), &format!("Remove {what}?"))? {
        return Ok(Exit::FAILED);
    }
    let done = context.call("wiki.remove", [get(&item, "path").cloned().unwrap_or(Value::Null)])?;
    context.print_with(&done, |done| format!("Removed {}. It is kept in the wiki's `.trash` folder.", jsv::safe(get(done, "removed"))));
    Ok(0)
}

fn wiki_history(context: &mut Context) -> Result<i32> {
    if context.args.len() != 1 {
        return Err(usage("Name the page (its path or title)."));
    }
    let history = context.call("wiki.history", [json!(context.args[0])])?;
    context.print_with(&history, |history| {
        let versions = items(get(history, "versions"));
        if versions.is_empty() {
            return format!("{} has no earlier versions.", named(history));
        }
        let rows: Vec<Vec<String>> = versions
            .iter()
            .map(|entry| vec![jsv::cell(get(entry, "id")), ago_now(get(entry, "time").unwrap_or(&Value::Null)), jsv::safe(get(entry, "by"))])
            .collect();
        format!(
            "{}\nRead one with `botkins wiki version {} <version>`. A version can be given by the start of its id.",
            table(&["VERSION", "WHEN", "BY"], &rows),
            page(get(history, "path"))
        )
    });
    Ok(0)
}

fn wiki_version(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage("Name the page and the version."));
    }
    let found = context.call("wiki.version", [json!(context.args[0]), json!(context.args[1])])?;
    if context.json {
        context.print(&found, None::<String>);
        return Ok(0);
    }
    context.stdout.write(&show(get(&found, "text")));
    context.note(&format!(
        "{}, the version {} ({}).",
        jsv::safe(get(&found, "path")),
        show(get(&found, "id")),
        ago_now(get(&found, "time").unwrap_or(&Value::Null))
    ));
    Ok(0)
}

fn wiki_restore(context: &mut Context) -> Result<i32> {
    if context.args.len() != 2 {
        return Err(usage("Name the page and the version."));
    }
    let found = context.call("wiki.version", [json!(context.args[0]), json!(context.args[1])])?;
    let when = ago_now(get(&found, "time").unwrap_or(&Value::Null));
    let replace = format!("the text of {} with the version from {when}", jsv::safe(get(&found, "path")));
    if !may_do(context, &format!("This replaces {replace}."), &format!("Replace {replace}?"))? {
        return Ok(Exit::FAILED);
    }
    let done = context.call("wiki.restore", [json!(context.args[0]), get(&found, "id").cloned().unwrap_or(Value::Null)])?;
    context.print_with(&done, |done| format!("Restored {} to the version from {when}. The text it had before is kept too.", named(done)));
    Ok(0)
}

fn decode(text: &str) -> Vec<u8> {
    let engine = GeneralPurpose::new(
        &alphabet::STANDARD,
        GeneralPurposeConfig::new().with_decode_padding_mode(DecodePaddingMode::Indifferent).with_decode_allow_trailing_bits(true),
    );
    let clean: String = text.chars().filter(|c| c.is_ascii_alphanumeric() || matches!(c, '+' | '/')).collect();
    engine.decode(clean).unwrap_or_default()
}

fn wiki_export(context: &mut Context) -> Result<i32> {
    if context.args.len() > 1 {
        return Err(usage("Name one page, or none for the whole wiki."));
    }
    let reference = context.args.first().cloned();
    let output = context.opt("output").map(str::to_owned);
    let list = context.flag("list");
    let format = context.opt("format").unwrap_or("zip").to_owned();
    let scope = context.opt("scope").map_or_else(|| if reference.is_none() { "all" } else { "page" }.to_owned(), str::to_owned);
    if !["zip", "html"].contains(&format.as_str()) {
        return Err(usage(if format == "pdf" {
            "A PDF is laid out by the app's window. Export html (--format html) and print it to PDF in a browser.".to_owned()
        } else {
            "The format is zip or html.".to_owned()
        }));
    }
    if !["all", "page", "project"].contains(&scope.as_str()) {
        return Err(usage("The scope is all, page or project."));
    }
    if (scope == "all") != reference.is_none() {
        return Err(usage(if scope == "all" {
            "A whole-wiki export has no page. Leave the page out, or give --scope page or project.".to_owned()
        } else {
            format!("A {scope} export starts from a page. Name it, or give --scope all.")
        }));
    }
    let mut options = Map::new();
    options.insert("scope".into(), json!(scope));
    if let Some(reference) = &reference {
        options.insert("page".into(), json!(reference));
    }
    if list {
        let plan = context.call("wiki.exportPlan", [Value::Object(options)])?;
        context.print_with(&plan, |shown| {
            let pages = items(get(shown, "pages"));
            if pages.is_empty() {
                return "The wiki has no pages to export.".to_owned();
            }
            let rows: Vec<Vec<String>> =
                pages.iter().map(|item| vec![jsv::safe(get(item, "path")), jsv::safe(get(item, "title")), jsv::cell(get(item, "why"))]).collect();
            table(&["PATH", "TITLE", "WHY"], &rows)
        });
        return Ok(0);
    }
    let Some(output) = output else {
        return Err(usage("Say where to write the file with --output <path>, or list the pages with --list."));
    };
    options.insert("format".into(), json!(format));
    let file = context.call("wiki.export", [Value::Object(options)])?;
    // A folder that exists gets the file under the name that the app made; anything else is the file.
    let mut target: PathBuf = resolve(Path::new(&output), &context.cwd);
    let mut existing = fs::metadata(&target).ok();
    if existing.as_ref().is_some_and(fs::Metadata::is_dir) {
        let name = show(get(&file, "name"));
        target = target.join(Path::new(&name).file_name().map_or_else(|| name.clone().into(), std::ffi::OsStr::to_owned));
        existing = fs::metadata(&target).ok();
    }
    let shown = target.to_string_lossy().into_owned();
    if existing.is_some()
        && !may_do(context, &format!("{} is there already. This replaces it.", safe(&shown)), &format!("{} is there already. Replace it?", safe(&shown)))?
    {
        return Ok(Exit::FAILED);
    }
    let bytes = match get(&file, "base64") {
        Some(encoded) => decode(&show(Some(encoded))),
        None => show(get(&file, "text")).into_bytes(),
    };
    let written = fs::OpenOptions::new()
        .write(true)
        .mode(0o600)
        .create(existing.is_none())
        .create_new(existing.is_none())
        .truncate(existing.is_some())
        .open(&target)
        .and_then(|mut handle| handle.write_all(&bytes));
    if let Err(error) = written {
        return Err(CliError::new(format!("The file {shown} can't be written: {}", node_error(&error, "open", Some(&shown)))));
    }
    let result = json!({"path": shown, "name": get(&file, "name"), "pages": get(&file, "pages"), "bytes": bytes.len()});
    context.print_with(&result, |done| {
        let pages = get(done, "pages");
        format!(
            "Wrote {}{} to {} ({} bytes).",
            show(pages),
            if pages == Some(&json!(1)) { " page" } else { " pages" },
            jsv::safe(get(done, "path")),
            js::grouped(bytes.len() as f64)
        )
    });
    Ok(0)
}
