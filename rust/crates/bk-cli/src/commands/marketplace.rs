//! The commands of `desktop/cli/commands/marketplace.mjs`.

use crate::args::Opt;
use crate::tree::Node;
use crate::{
    commands::tools::install_targets,
    context::Context,
    input::confirm,
    jsv::{self, field, get, items, length, show, yes},
    output::{CliError, Exit, Result, table, usage},
    shared::{safe, shell_word},
};
use bk_base::{Map, Value, js, json};

/// The commands of `cli/commands/marketplace.mjs`.
pub fn commands() -> Vec<(&'static str, Node)> {
    vec![
        ("marketplace", Node::group("Skills, packs, bot templates and A2UI recipes from the marketplaces", vec![
                ("recipes", Node::group("Browse, preview, install and remove signed Marketplace A2UI recipes", vec![
                    ("list", Node::leaf("List available and installed Marketplace A2UI recipes", "botkins marketplace recipes list [--refresh]", recipes_list)
                        .options(vec![Opt::flag("refresh", "Bypass the host cache and fetch the signed catalog again")])),
                    ("preview", Node::leaf("Verify and preview a Marketplace A2UI recipe without installing it", "botkins marketplace recipes preview <id> [--version <ver>]", recipes_preview)
                        .options(vec![Opt::text("version", "ver", "Specific recipe version to preview")])),
                    ("install", Node::leaf("Install or update a reviewed Marketplace A2UI recipe on this host", "botkins marketplace recipes install <id> [--version <ver>] [--digest <sha256>] [--yes]", recipes_install)
                        .options(vec![Opt::text("version", "ver", "Specific recipe version to install"), Opt::text("digest", "sha256", "The verified SHA-256 digest printed by `botkins marketplace recipes preview`"), Opt::flag("yes", "Don't ask first. Needs --digest")])
                        .details("Previews and verifies the recipe digest first, then asks to install. Non-interactive installs require `--yes --digest <sha256>` matching the exact reviewed bytes.")
                        .asks("--yes --digest")),
                    ("uninstall", Node::leaf("Remove an installed Marketplace A2UI recipe from this host", "botkins marketplace recipes uninstall <id> [--yes]", recipes_uninstall)
                        .options(vec![Opt::flag("yes", "Don't ask first")])
                        .asks("--yes")),
                ])
                    .details("Fetches the signed Botkins Marketplace recipe catalog, verifies immutable asset digests and A2UI catalog compatibility, and installs reviewed recipes into this host's a2ui-recipes folder.")),
                ("list", Node::leaf("List the skills, packs and templates", "botkins marketplace list", market_list)),
                ("show", Node::leaf("Show everything a skill, pack or template installs", "botkins marketplace show <id>", market_show)),
                ("install", Node::leaf("Install a skill or pack, or make a bot from a template", "botkins marketplace install <id> [--bot <name|id>]… [--all-bots] [--routine <name>]… [--no-routines] [--revision <commit>] [--yes]", market_install)
                    .options(vec![Opt::many("bot", "name|id", "Repeat for exactly these bots, including the caller only if named. Without flags, only the calling bot. From your terminal, choose bots or use --all-bots."), Opt::flag("all-bots", "Give new items to every bot, including future bots. Cannot be combined with --bot."), Opt::many("routine", "name", "For a template: a routine to keep (all of them without it)"), Opt::flag("no-routines", "For a template: keep none of its routines"), Opt::text("revision", "commit", "The catalog commit that you looked at (`botkins marketplace show` prints it)"), Opt::flag("yes", "Don't ask first. Needs --revision")])
                    .details("Shows the whole review first and asks. With no terminal, or with --json, it needs --yes with --revision, the catalog commit that `botkins marketplace show` prints; it is refused when the catalog has moved on since.")
                    .asks("--yes --revision")),
            ])
                .details("Lists what each marketplace lists under skills, packs, templates and signed A2UI recipes, and installs one after showing all of it. Plugins stay under `botkins plugins`, and version 1 and 2 templates under `botkins templates`.")),
    ]
}

fn one(context: &Context, what: &str) -> Result<String> {
    if context.args.len() != 1 {
        return Err(usage(what));
    }
    Ok(context.args[0].clone())
}

/// `safe(value.key)`.
fn said(value: &Value, key: &str) -> String {
    jsv::safe(get(value, key))
}

fn words(list: Option<&Value>) -> String {
    items(list).iter().map(|item| jsv::safe(Some(item))).collect::<Vec<_>>().join(", ")
}

fn indent(text: Option<&Value>, pad: &str) -> String {
    show(text).split('\n').map(|line| format!("{pad}{}", safe(line))).collect::<Vec<_>>().join("\n")
}

fn cadence(cadence: Option<&Value>) -> String {
    const DAYS: [&str; 7] = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
    let often = if field(cadence, "kind") == Some(&json!("weekly")) {
        let days: Vec<&str> =
            items(field(cadence, "days")).iter().map(|day| day.as_u64().and_then(|day| DAYS.get(usize::try_from(day).ok()?)).copied().unwrap_or("")).collect();
        format!("weekly on {}", days.join(", "))
    } else {
        show(field(cadence, "kind"))
    };
    format!("{often} at {}", show(field(cadence, "time")))
}

/// Which kind a listing id is, read from the catalog: skill, pack or template.
fn kind_of(context: &Context, id: &str) -> Result<&'static str> {
    let all = context.call("market.catalog", [])?;
    let wanted = json!(id);
    for (list, kind) in [("skills", "skill"), ("packs", "pack"), ("templates", "template")] {
        if items(get(&all, list)).iter().any(|item| get(item, "id") == Some(&wanted)) {
            return Ok(kind);
        }
    }
    Err(CliError::exit(format!("No skill, pack or template has the id {}. See `botkins marketplace list`.", safe(id)), Exit::FAILED, Some("NOT_FOUND")))
}

fn skill_lines(review: &Value) -> Vec<String> {
    let source = get(review, "source");
    let listing = get(review, "listing");
    let requires = field(listing, "requires");
    let mut lines = vec![format!(
        "  {} {}   license {}   {} files, {} bytes",
        said(review, "name"),
        jsv::safe(field(source, "version")),
        jsv::safe(field(source, "license")),
        length(get(review, "files")),
        show(get(review, "size"))
    )];
    if length(get(review, "executable")) > 0 {
        lines.push(format!("      executable files: {}", words(get(review, "executable"))));
    }
    if length(field(requires, "tools")) > 0 {
        lines.push(format!("      needs: {}", jsv::join(items(field(requires, "tools")), ", ")));
    }
    if length(field(requires, "optional")) > 0 {
        lines.push(format!("      uses when it can: {}", jsv::join(items(field(requires, "optional")), ", ")));
    }
    lines.extend(items(field(listing, "warnings")).iter().map(|warning| format!("      warning: {}", jsv::safe(Some(warning)))));
    if let Some(update) = get(review, "update").filter(|update| yes(Some(update))) {
        let counts = ["added", "changed", "removed"].iter().map(|key| format!("{} {key}", length(get(update, key)))).collect::<Vec<_>>().join(", ");
        lines.push(format!("      update from {}: {counts}", said(update, "from")));
    }
    lines
}

fn plugin_lines(plugin: &Value) -> Vec<String> {
    let installed = get(plugin, "installed");
    let differs = field(installed, "matchesRevision") == Some(&Value::Bool(false));
    let version = if yes(get(plugin, "version")) { format!(" {}", said(plugin, "version")) } else { String::new() };
    let state = if !yes(installed) {
        ""
    } else if differs {
        "   (installed, different revision)"
    } else {
        "   (installed)"
    };
    let mut lines = vec![format!("  {}{version}{state}", said(plugin, "name"))];
    let contents = get(plugin, "contents");
    for server in items(field(contents, "mcpServers")) {
        let reaches = if get(server, "kind") == Some(&json!("remote")) {
            said(server, "url")
        } else {
            let mut line = vec![get(server, "command").cloned().unwrap_or(Value::Null)];
            line.extend(items(get(server, "args")).iter().cloned());
            safe(&jsv::join(&line, " "))
        };
        lines.push(format!("      tool {}: {reaches}", said(server, "name")));
    }
    for hook in items(field(contents, "hooks")) {
        let at = get(hook, "event").filter(|event| !event.is_null()).or_else(|| get(hook, "when"));
        lines.push(format!("      hook at {}: {}", jsv::safe(at), said(hook, "command")));
    }
    if differs {
        lines.push("      warning: installed at a different revision; update it with `botkins plugins update` first.".to_owned());
    }
    lines
}

fn review_text(kind: &str, review: &Value) -> String {
    let listing = get(review, "listing");
    if kind == "skill" {
        let mut lines = vec![format!("Skill from {} at {}", jsv::safe(field(listing, "marketplaceName")), show(field(listing, "commit")))];
        lines.extend(skill_lines(review));
        lines.push(String::new());
        lines.push(indent(get(review, "text"), "    "));
        return lines.join("\n");
    }
    let heading = |word: &str| {
        format!("{word} {} {} from {} at {}", said(review, "name"), said(review, "version"), said(review, "marketplaceName"), show(get(review, "commit")))
    };
    let plugins = |lines: &mut Vec<String>| {
        if length(get(review, "plugins")) > 0 {
            lines.push("Plugins:".to_owned());
            lines.extend(items(get(review, "plugins")).iter().flat_map(plugin_lines));
        }
    };
    if kind == "pack" {
        let mut lines = vec![heading("Pack"), said(review, "summary"), "Skills:".to_owned()];
        lines.extend(items(get(review, "skills")).iter().flat_map(skill_lines));
        plugins(&mut lines);
        return lines.join("\n");
    }
    let mut lines = vec![heading("Template"), format!("Role: {}", said(review, "role"))];
    if yes(get(review, "summary")) {
        lines.push(format!("About: {}", said(review, "summary")));
    }
    lines.push("Instructions:".to_owned());
    lines.push(indent(get(review, "instructions"), "    "));
    if length(get(review, "skills")) > 0 {
        lines.push("Catalog skills:".to_owned());
        lines.extend(items(get(review, "skills")).iter().flat_map(skill_lines));
    }
    if length(get(review, "privateSkills")) > 0 {
        lines.push("Private skills:".to_owned());
        for skill in items(get(review, "privateSkills")) {
            lines.push(format!("  {}: {}", said(skill, "name"), said(skill, "description")));
            lines.push(indent(get(skill, "instructions"), "      "));
        }
    }
    plugins(&mut lines);
    if length(get(review, "routines")) > 0 {
        lines.push("Routines:".to_owned());
        for routine in items(get(review, "routines")) {
            let starts = if yes(get(routine, "active")) { ", starts on" } else { ", starts paused" };
            lines.push(format!("  {}: {}{starts}", said(routine, "name"), cadence(get(routine, "cadence"))));
            lines.push(indent(get(routine, "instructions"), "      "));
        }
    }
    lines.join("\n")
}

fn preview_of(kind: &str) -> &'static str {
    match kind {
        "skill" => "market.skillPreview",
        "pack" => "market.packPreview",
        _ => "market.templatePreview",
    }
}

fn author_name(author: Option<&Value>) -> String {
    match author {
        Some(Value::String(name)) => name.clone(),
        other => {
            let named = field(other, "name").filter(|name| yes(Some(name))).or_else(|| field(other, "id").filter(|id| yes(Some(id))));
            named.map_or_else(String::new, |name| show(Some(name)))
        }
    }
}

/// The first of the values that counts as true, or the fallback.
fn first<'a>(values: &[Option<&'a Value>], fallback: &'a Value) -> &'a Value {
    values.iter().copied().flatten().find(|value| yes(Some(value))).unwrap_or(fallback)
}

fn recipe_text(review: &Value) -> String {
    let mut lines = vec![
        format!("Recipe {} ({} v{})", said(review, "title"), said(review, "id"), said(review, "version")),
        format!(
            "Author: {}   License: {}   Catalog: v{}+",
            safe(&author_name(get(review, "author"))),
            said(review, "license"),
            show(get(review, "minCatalogVersion"))
        ),
    ];
    if length(get(review, "tags")) > 0 {
        lines.push(format!("Tags: {}", words(get(review, "tags"))));
    }
    lines.push(format!("Digest: {} ({} bytes)", show(get(review, "sha256")), show(get(review, "bytes"))));
    if yes(get(review, "updateRequired")) {
        let newer = json!("Newer A2UI catalog required.");
        lines.push(format!("Update required: {}", jsv::safe(Some(first(&[field(get(review, "compatibility"), "reason")], &newer)))));
    }
    lines.push(String::new());
    let none = json!("");
    lines.push(jsv::safe(Some(first(&[get(review, "fallbackText"), get(review, "description")], &none))));
    lines.join("\n")
}

fn recipes_list(context: &mut Context) -> Result<i32> {
    let result = context.call("market.recipeList", [json!({"refresh": context.flag("refresh")})])?;
    context.print_with(&result, |all| {
        if length(get(all, "recipes")) == 0 {
            return if yes(get(all, "error")) {
                format!("Could not load recipes: {}", said(all, "error"))
            } else {
                "No Marketplace recipes available.".to_owned()
            };
        }
        let rows: Vec<Vec<String>> = items(get(all, "recipes"))
            .iter()
            .map(|recipe| {
                let state = if yes(get(recipe, "updateRequired")) {
                    "update required"
                } else if yes(get(recipe, "delisted")) {
                    "delisted"
                } else if !yes(get(recipe, "installed")) {
                    "available"
                } else if yes(get(recipe, "updateAvailable")) {
                    "update available"
                } else {
                    "installed"
                };
                vec![
                    jsv::cell(get(recipe, "id")),
                    jsv::cell(get(recipe, "version")),
                    safe(&author_name(get(recipe, "author"))),
                    state.to_owned(),
                    js::head(&said(recipe, "title"), 60).to_owned(),
                ]
            })
            .collect();
        table(&["ID", "VERSION", "AUTHOR", "STATE", "TITLE"], &rows)
    });
    Ok(Exit::OK)
}

const RECIPE: &str = "Name a recipe by its id (publisher/slug) from `botkins marketplace recipes list`.";

/// The preview of the recipe the word names, at the version asked for.
fn recipe_preview(context: &Context, id: &str) -> Result<Value> {
    let version = context.opt("version").filter(|version| !version.is_empty()).map_or(Value::Null, |version| json!({"version": version}));
    context.call("market.recipePreview", [json!(id), version])
}

fn recipes_preview(context: &mut Context) -> Result<i32> {
    let id = one(context, RECIPE)?;
    let review = recipe_preview(context, &id)?;
    context.print_with(&review, recipe_text);
    Ok(Exit::OK)
}

fn recipes_install(context: &mut Context) -> Result<i32> {
    let id = one(context, RECIPE)?;
    let review = recipe_preview(context, &id)?;
    context.err(&recipe_text(&review));
    if yes(get(&review, "updateRequired")) || !yes(get(&review, "reviewToken")) {
        let update = json!("Update required before installing this recipe.");
        return Err(CliError::exit(show(Some(first(&[field(get(&review, "compatibility"), "reason")], &update))), Exit::FAILED, Some("UPDATE_REQUIRED")));
    }
    let digest = context.opt("digest").filter(|digest| !digest.is_empty()).map(str::to_owned);
    if context.flag("yes") {
        if digest.is_none() {
            return Err(usage(format!(
                "--yes needs --digest: the verified SHA-256 from `botkins marketplace recipes preview -- {}`.",
                shell_word(&id, "<id>")
            )));
        }
    } else if !context.stdin.is_tty() || context.json {
        return Err(usage(format!(
            "Installing a recipe needs confirmation. Run `botkins marketplace recipes preview -- {}`, then pass `--yes --digest=<sha256>`.",
            shell_word(&id, "<id>")
        )));
    } else if !confirm(context, if yes(get(&review, "installed")) { "Update this recipe on this host?" } else { "Install this recipe on this host?" })? {
        return Ok(Exit::FAILED);
    }
    if let Some(digest) = digest
        && get(&review, "sha256") != Some(&json!(js::trim(&digest).to_lowercase()))
    {
        return Err(CliError::exit("The recipe digest changed after you previewed it. Preview it again.", Exit::FAILED, Some("DIGEST_CHANGED")));
    }
    let result = context.call("market.recipeInstall", [get(&review, "reviewToken").cloned().unwrap_or(Value::Null)])?;
    context.print_with(&result, |done| {
        if yes(get(done, "unchanged")) {
            return format!("Recipe {} v{} is already installed with identical bytes.", said(done, "id"), said(done, "version"));
        }
        let word = if get(done, "status") == Some(&json!("updated")) { "Updated" } else { "Installed" };
        format!("{word} recipe {} v{} ({}).", said(done, "id"), said(done, "version"), js::head(&show(get(done, "sha256")), 12))
    });
    Ok(Exit::OK)
}

fn recipes_uninstall(context: &mut Context) -> Result<i32> {
    let id = one(context, "Name an installed recipe by its id (publisher/slug).")?;
    if !context.flag("yes") {
        if !context.stdin.is_tty() || context.json {
            return Err(usage("Removing a recipe needs `--yes` when not at a terminal."));
        }
        if !confirm(context, &format!("Remove recipe {} from this host? Existing chat cards keep working.", safe(&id)))? {
            return Ok(Exit::FAILED);
        }
    }
    let result = context.call("market.recipeUninstall", [json!(id)])?;
    context.print_with(&result, |done| {
        if yes(get(done, "removed")) {
            format!("Removed recipe {} from this host.", said(done, "id"))
        } else {
            format!("Recipe {} was not installed.", said(done, "id"))
        }
    });
    Ok(Exit::OK)
}

fn market_list(context: &mut Context) -> Result<i32> {
    let all = context.call("market.catalog", [])?;
    context.print_with(&all, |all| {
        let summary = |value: Option<&Value>| js::head(&jsv::safe(value), 80).to_owned();
        let mut rows: Vec<Vec<String>> = Vec::new();
        for skill in items(get(all, "skills")) {
            let state = if !yes(get(skill, "installed")) {
                ""
            } else if yes(get(skill, "update")) {
                "update"
            } else {
                "installed"
            };
            rows.push(vec![
                "skill".to_owned(),
                jsv::cell(get(skill, "id")),
                jsv::cell(get(skill, "version")),
                state.to_owned(),
                summary(get(skill, "summary")),
            ]);
        }
        for pack in items(get(all, "packs")) {
            rows.push(vec!["pack".to_owned(), jsv::cell(get(pack, "id")), jsv::cell(get(pack, "version")), String::new(), summary(get(pack, "summary"))]);
        }
        for template in items(get(all, "templates")) {
            let about = get(template, "summary").filter(|summary| yes(Some(summary))).or_else(|| get(template, "role"));
            rows.push(vec!["template".to_owned(), jsv::cell(get(template, "id")), jsv::cell(get(template, "version")), String::new(), summary(about)]);
        }
        if rows.is_empty() {
            "No marketplace lists skills, packs or templates.".to_owned()
        } else {
            table(&["KIND", "ID", "VERSION", "STATE", "SUMMARY"], &rows)
        }
    });
    Ok(Exit::OK)
}

const LISTING: &str = "Name a listing by its id from `botkins marketplace list`.";

/// The catalog commit a review is of.
fn commit_of(review: &Value) -> Option<&Value> {
    get(review, "commit").filter(|commit| !commit.is_null()).or_else(|| field(get(review, "listing"), "commit"))
}

fn market_show(context: &mut Context) -> Result<i32> {
    let id = one(context, LISTING)?;
    let kind = kind_of(context, &id)?;
    let review = context.call(preview_of(kind), [json!(id)])?;
    context.print_with(&review, |review| format!("{}\nCatalog commit: {}", review_text(kind, review), show(commit_of(review))));
    Ok(Exit::OK)
}

fn market_install(context: &mut Context) -> Result<i32> {
    let id = one(context, LISTING)?;
    let kind = kind_of(context, &id)?;
    let review = context.call(preview_of(kind), [json!(id)])?;
    let commit = commit_of(&review).cloned();
    context.err(&review_text(kind, &review));
    if context.flag("yes") {
        if context.opt("revision").is_none() {
            return Err(usage(format!(
                "--yes needs --revision: the catalog commit that you looked at. `botkins marketplace show -- {}` prints it.",
                shell_word(&id, "<its id>")
            )));
        }
    } else if !context.stdin.is_tty() || context.json {
        return Err(usage(format!(
            "Installing from a marketplace needs a person's yes. Look at it with `botkins marketplace show -- {}`, then give `--yes --revision=<its catalog commit>`.",
            shell_word(&id, "<its id>")
        )));
    } else if !confirm(context, if kind == "template" { "Make this bot?" } else { "Install it?" })? {
        return Ok(Exit::FAILED);
    }
    if context.opt("revision").is_some_and(|revision| commit.as_ref().and_then(Value::as_str) != Some(revision)) {
        return Err(CliError::new("The catalog changed after you looked at it. Look at it again."));
    }
    if kind == "template" && (context.options.has("bot") || context.flag("all-bots")) {
        return Err(usage("A template creates its own bot. Use --bot or --all-bots only for skills and packs."));
    }
    let bots = if kind == "template" { None } else { Some(install_targets(context)?) };
    let token = get(&review, "token").cloned().unwrap_or(Value::Null);
    let payload = |key: &str, value: Option<Value>| {
        let mut all = Map::new();
        if let Some(commit) = commit.clone().filter(|_| kind != "skill") {
            all.insert("commit".to_owned(), commit);
        }
        if let Some(value) = value.filter(|value| yes(Some(value))) {
            all.insert(key.to_owned(), value);
        }
        Value::Object(all)
    };
    if kind == "template" {
        let routines = if context.flag("no-routines") {
            Some(json!([]))
        } else {
            let named = context.options.many("routine");
            (!named.is_empty()).then(|| json!(named))
        };
        let done = context.call("market.templateInstall", [token, payload("routines", routines)])?;
        let name = said(&review, "name");
        context.print_with(&done, |done| format!("Made the bot {name} ({}).", show(get(done, "botId"))));
        return Ok(Exit::OK);
    }
    let method = if kind == "skill" { "market.skillInstall" } else { "market.packInstall" };
    let done = context.call(method, [token, payload("bots", bots)])?;
    context.print_with(&done, |done| {
        if length(get(done, "conflicts")) > 0 {
            return format!("A skill with this name is installed already: {}", words(get(done, "conflicts")));
        }
        let mut added: Vec<Value> = items(get(done, "added")).to_vec();
        if kind == "pack" {
            added.extend(items(get(done, "plugins")).iter().cloned());
        }
        format!("Installed {}.", words(Some(&Value::Array(added))))
    });
    Ok(Exit::OK)
}
