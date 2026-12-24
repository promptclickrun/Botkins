//! The control calls for plugins by their names, bots by their names, and a plugin's sign-outs
//! (`control-plugins.mjs`), and the plugin-family calls that go to the app by their own names
//! (the end of `controlApi` in `control.mjs`).

use bk_base::{Json, Map, Result, Value, js, json};
use bk_core::Workspace;
use regex::Regex;
use std::sync::LazyLock;

use crate::{
    api::{Api, Req, bad, coded, needs_yes_to_lose, truth},
    lookup::bot,
    terminal::ToolOwner,
    tools::start_tool_sign_in,
};

const LOOK_AGAIN: &str = "This plugin is not the one that was looked at: its revision is another one now. Look at it again with `botkins plugins show`.";

/// What of a plugin runs here: each hook and each tool that is a program. It is made from the plugin's description and from nothing else.
pub fn plugin_runs(contents: &Value) -> Vec<Value> {
    let list = |key: &str| contents.at(key).as_array().cloned().unwrap_or_default();
    let array = |value: &Value| if value.is_array() { value.clone() } else { json!([]) };
    let mut out = Vec::new();
    for hook in list("hooks") {
        let mut shown = Map::new();
        shown.insert("what".into(), json!("hook"));
        shown.insert("when".into(), hook.at("event").clone());
        shown.insert("command".into(), hook.at("command").clone());
        shown.insert("env".into(), array(hook.at("env")));
        if hook.at("envNotSet").as_array().is_some_and(|list| !list.is_empty()) {
            shown.insert("envNotSet".into(), hook.at("envNotSet").clone());
        }
        if !hook.at("timeoutSec").is_null() {
            shown.insert("timeoutSec".into(), hook.at("timeoutSec").clone());
        }
        out.push(Value::Object(shown));
    }
    for server in list("mcpServers").iter().filter(|server| server.at("kind") == &json!("local")) {
        let mut shown = Map::new();
        shown.insert("what".into(), json!("tool"));
        shown.insert("name".into(), server.at("name").clone());
        shown.insert("command".into(), server.at("command").clone());
        shown.insert("args".into(), array(server.at("args")));
        shown.insert("env".into(), array(server.at("env")));
        if server.at("envNotSet").as_array().is_some_and(|list| !list.is_empty()) {
            shown.insert("envNotSet".into(), server.at("envNotSet").clone());
        }
        if truth(server.at("cwd")) {
            shown.insert("cwd".into(), server.at("cwd").clone());
        }
        out.push(Value::Object(shown));
    }
    out
}

/// Where a plugin reaches on the web: each tool that is an address, with how Botkins talks to it, each header with its value as the plugin wrote it, and the client id of its sign-in.
pub fn plugin_reaches(contents: &Value) -> Vec<Value> {
    contents
        .at("mcpServers")
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default()
        .iter()
        .filter(|server| server.at("kind") == &json!("remote"))
        .map(|server| {
            let mut out = Map::new();
            out.insert("name".into(), server.at("name").clone());
            if truth(server.at("type")) {
                out.insert("type".into(), server.at("type").clone());
            }
            if let Some(url) = server.get("url") {
                out.insert("url".into(), url.clone());
            }
            out.insert("headers".into(), if server.at("headers").is_null() { json!([]) } else { server.at("headers").clone() });
            if truth(server.at("oauth")) {
                out.insert("signsIn".into(), json!(true));
            }
            if truth(server.at("oauthClientId")) {
                out.insert("oauthClientId".into(), server.at("oauthClientId").clone());
            }
            Value::Object(out)
        })
        .collect()
}

/// The installed plugins as the app shows them.
fn installed(req: &Req) -> Vec<Value> {
    let registry = req.ws.registry();
    registry
        .shown()
        .iter()
        .find(|shown| shown.name == "plugins")
        .map(|shown| (shown.make)(&req.ws, &req.ws.read()))
        .and_then(|made| made.as_array().cloned())
        .unwrap_or_default()
}

/// An installed plugin by its id, or by its name when exactly one has it.
fn plugin(req: &Req, reference: &Value) -> Result<Value> {
    let Some(wanted) = reference.as_str().map(js::trim).filter(|wanted| !wanted.is_empty()) else { return Err(bad("Give a plugin's id or name.")) };
    let list = installed(req);
    if let Some(found) = list.iter().find(|entry| entry.text("id") == Some(wanted)) {
        return Ok(found.clone());
    }
    let lower = wanted.to_lowercase();
    let named: Vec<&Value> =
        list.iter().filter(|entry| if entry.at("name").is_null() { String::new() } else { js::string(entry.at("name")) }.to_lowercase() == lower).collect();
    if named.len() > 1 {
        return Err(coded("AMBIGUOUS", format!("More than one plugin is called {wanted}. Use its id (see `botkins plugins list`).")));
    }
    named
        .first()
        .map(|found| (*found).clone())
        .ok_or_else(|| coded("NOT_FOUND", format!("No installed plugin is called {wanted}. See `botkins plugins list`.")))
}

/// "all", or bots by their names or ids, as the app's own call takes them: ids.
fn bot_ids(req: &Req, bots: &Value) -> Result<Value> {
    if bots == &json!("all") {
        return Ok(json!("all"));
    }
    let Some(refs) = bots.as_array().filter(|refs| !refs.is_empty()) else { return Err(bad("Give `all`, or the bots.")) };
    refs.iter().map(|reference| bot(&req.ws, reference).map(|found| found.at("id").clone())).collect::<Result<Vec<_>>>().map(Value::Array)
}

/// Who gets a plugin, by name: "all", or the names in the order of the plugin's own list (a bot that is gone is left out).
fn bot_names(req: &Req, bots: &Value) -> Value {
    if bots == &json!("all") {
        return json!("all");
    }
    let state = req.ws.read();
    let names: Vec<Value> = bots
        .as_array()
        .map(Vec::as_slice)
        .unwrap_or_default()
        .iter()
        .filter_map(|id| state.bots().iter().find(|entry| Some(entry.id.as_str()) == id.as_str()).map(|entry| json!(entry.name)))
        .collect();
    Value::Array(names)
}

fn view(req: &Req, entry: &Value) -> Value {
    let mut out = entry.as_object().cloned().unwrap_or_default();
    out.insert("botNames".into(), bot_names(req, entry.at("bots")));
    out.insert("runs".into(), Value::Array(plugin_runs(entry.at("contents"))));
    out.insert("reaches".into(), Value::Array(plugin_reaches(entry.at("contents"))));
    Value::Object(out)
}

/// A revision as a caller gives it: the string, or { revision } as a phone sends it to the app. Nothing when none was given.
fn revision_of(value: &Value) -> Option<Value> {
    let given = if value.is_object() { value.at("revision") } else { value };
    (!given.is_null()).then(|| given.clone())
}

/// The revision that was looked at: the app takes no install and no update without one, and this says so in the command line's words.
fn looked(options: &Value) -> Result<()> {
    static REVISION: LazyLock<Regex> = LazyLock::new(|| Regex::new("^[a-f0-9]{64}$").expect("a fixed pattern"));
    match options.at("revision").as_str() {
        Some(revision) if REVISION.is_match(revision) => Ok(()),
        _ => {
            Err(bad("Give the revision of the plugin that was looked at (`botkins plugins show` prints it). A plugin is not installed or updated without it."))
        }
    }
}

fn the_name(found: &Value) -> String {
    js::string(if found.at("name").is_null() { found.at("id") } else { found.at("name") })
}

/// The tool of a plugin that signs in, for a sign-in: the one it has, or the one named. A plugin with several needs the name,
/// and the refusal lists them. With `starting` the app's own check of the copy comes first.
fn signing_tool(req: &Req, reference: &Value, tool: &Value, starting: bool) -> Result<(Value, Value)> {
    let found = plugin(req, reference)?;
    let servers = req.terminal.signins().plugin_tools(js::string(found.at("id")).as_str());
    let names: Vec<String> = servers.iter().map(|server| js::string(server.at("manifestName"))).collect();
    if servers.is_empty() {
        return Err(coded("NOT_FOUND", format!("{} has no tool that signs in.", the_name(&found))));
    }
    let server = if tool.is_null() {
        if servers.len() > 1 {
            return Err(bad(format!("{} has {} tools that sign in: {}. Say which with --tool.", the_name(&found), servers.len(), names.join(", "))));
        }
        servers[0].clone()
    } else {
        let Some(server) = servers.iter().find(|entry| entry.at("manifestName") == tool) else {
            return Err(coded("NOT_FOUND", format!("{} has no tool by that name that signs in. It has: {}.", the_name(&found), names.join(", "))));
        };
        server.clone()
    };
    if starting {
        req.terminal.signins().check_plugin_tool(&js::string(server.at("id")))?;
    }
    Ok((found, server))
}

/// A plugin's tool as a sign-in names it: the plugin, then the tool.
fn called(found: &Value, server: &Value) -> String {
    format!("{} / {}", the_name(found), js::string(server.at("manifestName")))
}

/// Registers the calls of this area.
pub fn add(api: &mut Api) {
    api.now("plugins.list", |req| Ok(Value::Array(installed(req).iter().map(|entry| view(req, entry)).collect())));
    api.now("plugins.get", |req| Ok(view(req, &plugin(req, req.arg(0))?)));
    // A plugin as its source is now, with what of it runs here, and the revision that an install or update of exactly this names.
    api.add("plugins.preview", |req| async move {
        let preview = req.handler("plugins.preview", vec![req.arg(0).clone()]).await?;
        let mut out = preview.as_object().cloned().unwrap_or_default();
        out.insert("runs".into(), Value::Array(plugin_runs(preview.at("contents"))));
        out.insert("reaches".into(), Value::Array(plugin_reaches(preview.at("contents"))));
        Ok(Value::Object(out))
    });
    // (Each answer says what of the plugin runs here, so a caller that reads JSON has it too.)
    api.add("plugins.install", |req| async move {
        let options = req.options(1).clone();
        looked(&options)?;
        let mut given = options.as_object().cloned().unwrap_or_default();
        if let Some(bots) = options.get("bots") {
            given.insert("bots".into(), bot_ids(&req, bots)?);
        }
        let installed = req.handler("plugins.install", vec![req.arg(0).clone(), Value::Object(given)]).await?;
        Ok(view(&req, &installed))
    });
    api.add("plugins.update", |req| async move {
        let found = plugin(&req, req.arg(0))?;
        looked(req.options(1))?;
        let updated = req.handler("plugins.update", vec![found.at("id").clone(), req.options(1).clone()]).await?;
        Ok(view(&req, &updated))
    });
    // On or off. To switch on a plugin that runs commands here, the caller names the revision that was looked at, and it
    // must be the installed one: a plugin that was updated between the look and the yes is not switched on by that yes.
    api.add("plugins.setEnabled", |req| async move {
        let found = plugin(&req, req.arg(0))?;
        let revision = revision_of(req.arg(2));
        let wrong = revision.as_ref() != found.get("revision").filter(|own| !own.is_null());
        if req.arg(1) == &json!(true) && found.at("enabled") == &json!(false) && !plugin_runs(found.at("contents")).is_empty() && wrong {
            return Err(bad(if revision.is_none() {
                "This plugin runs commands on this computer. Give the revision that was looked at (`botkins plugins show` prints it)."
            } else {
                LOOK_AGAIN
            }));
        }
        let mut args = vec![found.at("id").clone(), json!(req.arg(1) == &json!(true))];
        if let Some(revision) = revision {
            args.push(json!({"revision": revision}));
        }
        req.handler("plugins.setEnabled", args).await?;
        Ok(view(&req, &plugin(&req, found.at("id"))?))
    });
    // Adds a plugin from a folder. A plugin that runs commands here arrives switched off, and `plugins.setEnabled` switches it
    // on with the revision that was looked at. A plugin that runs nothing arrives switched on.
    api.add("plugins.addFolder", |req| async move {
        let input = req.arg(0);
        let path = if input.is_string() { input.clone() } else { input.at("path").clone() };
        let mut given = json!({"enabled": false});
        if !input.is_string() {
            given["bots"] = bot_ids(&req, input.at("bots"))?;
        }
        let added = req.handler("plugins.addFolder", vec![path, given]).await?;
        if plugin_runs(added.at("contents")).is_empty() {
            req.handler("plugins.setEnabled", vec![added.at("id").clone(), json!(true)]).await?;
        }
        Ok(view(&req, &plugin(&req, added.at("id"))?))
    });
    api.add("plugins.configure", |req| async move {
        let found = plugin(&req, req.arg(0))?;
        req.handler("plugins.configure", vec![found.at("id").clone(), req.arg(1).clone()]).await
    });
    // Removing a plugin deletes its saved settings and sign-ins: that needs `options.agreed: true`.
    api.add("plugins.uninstall", |req| async move {
        let found = plugin(&req, req.arg(0))?;
        needs_yes_to_lose(
            req.arg(1),
            &format!("Removing the plugin {}, which deletes its saved settings and sign-ins,", the_name(&found)),
            "botkins plugins uninstall",
        )?;
        req.handler("plugins.uninstall", vec![found.at("id").clone()]).await
    });
    // Which bots have a plugin. A plugin that is on and runs commands here is shown first before more bots get it, and the
    // caller names the revision that was looked at.
    api.add("plugins.setBots", |req| async move {
        let found = plugin(&req, req.arg(0))?;
        let revision = revision_of(req.arg(2));
        let ids = bot_ids(&req, req.arg(1))?;
        let have = found.at("bots");
        let wider = have != &json!("all") && (ids == json!("all") || ids.as_array().is_some_and(|ids| ids.iter().any(|id| !have.as_array().is_some_and(|have| have.contains(id)))));
        if truth(found.at("enabled")) && wider && !plugin_runs(found.at("contents")).is_empty() && revision.is_none() {
            return Err(bad("This plugin is on and runs commands on this computer. Look at it first (`botkins plugins show`), then give the revision that was looked at, to give it to more bots."));
        }
        if revision.as_ref().is_some_and(|revision| Some(revision) != found.get("revision")) {
            return Err(bad(LOOK_AGAIN));
        }
        let mut args = vec![found.at("id").clone(), ids];
        if let Some(revision) = revision {
            args.push(json!({"revision": revision}));
        }
        req.handler("plugins.setBots", args).await?;
        Ok(view(&req, &plugin(&req, found.at("id"))?))
    });
    // Starts the sign-in of a tool of a plugin through a browser on any device, as `tools.signIn` does for a tool of the list.
    // The answer is { session, minutes, id, name, plugin, tool }.
    api.add("plugins.signIn", |req| async move {
        let (found, server) = signing_tool(&req, req.arg(0), req.arg(1), true)?;
        let started =
            start_tool_sign_in(&req, ToolOwner::Plugins, &js::string(server.at("id")), &called(&found, &server), req.arg(2), "plugins.signIn").await?;
        let mut out = started.as_object().cloned().unwrap_or_default();
        out.insert("plugin".into(), found.at("id").clone());
        out.insert("tool".into(), server.at("manifestName").clone());
        Ok(Value::Object(out))
    });
    // The second step with no terminal: the address the browser was sent back to. Waits for the end of the sign-in.
    api.add("plugins.signIn.answer", |req| async move {
        let (_, server) = signing_tool(&req, req.arg(0), req.arg(1), false)?;
        req.terminal.signins().answer_tool(&js::string(server.at("id")), req.arg(2)).await
    });
    // Ends the open sign-in of a plugin's tool, whoever started it.
    api.add("plugins.signIn.end", |req| async move {
        let (found, server) = signing_tool(&req, req.arg(0), req.arg(1), false)?;
        let ended = req.terminal.signins().cancel_tool(&js::string(server.at("id"))).await?;
        let mut out = Map::new();
        out.insert("id".into(), server.at("id").clone());
        out.insert("name".into(), json!(called(&found, &server)));
        out.extend(ended.as_object().cloned().unwrap_or_default());
        Ok(Value::Object(out))
    });
    // Forgets the sign-ins of a plugin's tools. A sign-in that is forgotten cannot be got back: that needs `options.agreed: true`.
    api.add("plugins.signOut", |req| async move {
        let found = plugin(&req, req.arg(0))?;
        needs_yes_to_lose(
            req.arg(1),
            &format!("Signing out of the plugin {}, which forgets the sign-ins of its tools,", the_name(&found)),
            "botkins plugins sign-out",
        )?;
        // The plugin's own list of the tools that sign in, whatever state the plugin is in: one that needs a setting, or has an error, can still hold a sign-in.
        let servers = req.terminal.signins().plugin_tools(&js::string(found.at("id")));
        let held = servers.iter().filter(|server| server.at("signedIn") == &json!(true)).count();
        for server in &servers {
            req.handler("signOutMcpServer", vec![server.at("id").clone()]).await?;
        }
        Ok(view_of_sign_out(&found, servers.len(), held))
    });
}

fn view_of_sign_out(found: &Value, tools: usize, held: usize) -> Value {
    let mut out = Map::new();
    out.insert("id".into(), found.at("id").clone());
    if let Some(name) = found.get("name") {
        out.insert("name".into(), name.clone());
    }
    out.insert("tools".into(), json!(tools));
    out.insert("signedOut".into(), json!(held));
    Value::Object(out)
}

/// The calls of the app that a plugin, a package, a catalog or the market has go by their own names ("plugins.browse", …), as a
/// phone makes them. Their names are the ones the workspace answers, so this takes what it has when the host starts.
pub fn pass_through(api: &mut Api, ws: &Workspace) {
    // The signed catalog's preview also has a private fallback. A socket caller is not an owner device.
    api.add("market.recipePreview", |req| async move {
        if req.arg(0).as_str().is_some_and(|id| id.starts_with("local/")) {
            return Err(bk_base::Error::new("Preview a private recipe on the owner's phone or computer."));
        }
        req.handler("market.recipePreview", req.args.0.clone()).await
    });
    api.add("market.recipeUninstall", |req| async move {
        match req.arg(0).as_str() {
            Some(id) if !id.starts_with("local/") => req.handler("market.recipeUninstall", vec![req.arg(0).clone()]).await,
            _ => Err(bk_base::Error::new("Remove a private recipe on the owner's phone or computer.")),
        }
    });
    const KEPT_BACK: [&str; 8] = [
        "market.recipeDraftPreview",
        "market.recipeDraftInstall",
        "market.recipeDraftExport",
        "personalities",
        "setPersonality",
        "market.personalityList",
        "market.personalityPreview",
        "market.hookInstall",
    ];
    for name in ws.registry().methods() {
        if api.has(name) || KEPT_BACK.contains(&name) {
            continue;
        }
        if ["plugins.", "piPackages.", "market.", "mcpCatalog."].iter().any(|prefix| name.starts_with(prefix)) || name == "skills.upload" {
            api.add_named(name.to_owned(), move |req| async move { req.handler(name, req.args.0.clone()).await });
        }
    }
}
