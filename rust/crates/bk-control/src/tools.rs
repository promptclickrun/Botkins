//! Tools (MCP servers), skills, and what a bot has of them (`control-tools.mjs`): the part of the command
//! line that lets a person, or an agent whose person asked, change what a bot can reach. Each call wraps the
//! app's own call, which checks what it is given.
//!
//! A secret (an environment value, a header's value, a client secret) goes in through these calls and never
//! comes out: every answer names the keys that have a value, not the values.

use std::sync::Arc;

use bk_base::{Error, Json, Map, Result, Value, js, json};
use bk_state::Docs;

use crate::{
    api::{Api, Req, bad, coded, needs_yes_to_lose, text, truth, view, words},
    coverage::{spread, thing_for_log},
    lookup::{bot, pick_named},
    scripts::{clean_script_command, script_revision},
    terminal::ToolOwner,
};

/// The exposures a tool can have (`MCP_EXPOSURES`).
const EXPOSURES: [&str; 3] = ["direct", "deferred", "codemode"];

/// Registers the calls of this area.
pub fn add(api: &mut Api) {
    install_targets(api);
    tools(api);
    sign_in(api);
    skills(api);
    bot_calls(api);
}

/// What a tool starts on this computer, as one line, or none for a web address.
pub fn runs(server: &Value) -> Option<Vec<Value>> {
    let kind = server.at("type");
    let starts = kind == &json!("stdio") || (!truth(kind) && !truth(server.at("url"))) || kind == &json!("local");
    starts.then(|| std::iter::once(server.at("command").clone()).chain(spread(server.at("args"))).collect())
}

/// Does this input of the app's own form start a program on this computer?
fn starts_program(input: &Value) -> bool {
    input.is_object() && input.at("command").is_string() && runs(input).is_some()
}

/// A change that starts a program is shown to the person first. The caller's word that it was is `agreed: true`.
pub fn need_agreed(options: &Value, what: &str) -> Result<()> {
    if options.get("agreed") == Some(&json!(true)) {
        return Ok(());
    }
    Err(coded(
        "NEEDS_YES",
        format!(
            "{what} starts a program on this computer, as the user that runs Botkins. Show the person the line that will run, and give `agreed: true` (on the command line, `--yes`)."
        ),
    ))
}

/// The tools as the app shows them: secrets as the names that have a value.
fn servers(req: &Req) -> Vec<Value> {
    let registry = req.ws.registry();
    registry
        .shown()
        .iter()
        .find(|shown| shown.name == "mcpServers")
        .map(|shown| (shown.make)(&req.ws, &req.ws.read()))
        .and_then(|made| made.as_array().cloned())
        .unwrap_or_default()
}

fn tool(req: &Req, reference: &Value) -> Result<Value> {
    pick_named(&servers(req), reference, "tool", "botkins tools list").cloned()
}

/// A tool as the command line shows it. `env` and `headers` are the names that have a value.
fn tool_view(server: &Value) -> Value {
    let line = runs(server);
    let mut out = view([
        ("id", Some(server.at("id").clone())),
        ("name", Some(server.at("name").clone())),
        ("kind", Some(json!(if line.is_some() { "command" } else { "web" }))),
        ("type", server.get("type").cloned()),
        ("enabled", Some(json!(server.at("enabled") != &json!(false)))),
    ]);
    let Value::Object(map) = &mut out else { return out };
    for key in ["exposure", "backgroundSync"] {
        if truth(server.at(key)) {
            map.insert(key.into(), server.at(key).clone());
        }
    }
    if server.at("recordTypes").is_array() {
        map.insert("recordTypes".into(), server.at("recordTypes").clone());
    }
    match line {
        Some(line) => {
            map.insert("command".into(), server.at("command").clone());
            map.insert("args".into(), if server.at("args").is_null() { json!([]) } else { server.at("args").clone() });
            if truth(server.at("cwd")) {
                map.insert("cwd".into(), server.at("cwd").clone());
            }
            map.insert("runs".into(), Value::Array(line));
        }
        None => {
            if let Some(url) = server.get("url") {
                map.insert("url".into(), url.clone());
            }
        }
    }
    map.insert("env".into(), if server.at("env").is_null() { json!([]) } else { server.at("env").clone() });
    map.insert("headers".into(), if server.at("headers").is_null() { json!([]) } else { server.at("headers").clone() });
    if truth(server.at("needs").get("length").unwrap_or(&Value::Null)) || server.at("needs").as_array().is_some_and(|needs| !needs.is_empty()) {
        map.insert("needs".into(), server.at("needs").clone());
    }
    if truth(server.at("auth")) {
        map.insert("auth".into(), server.at("auth").clone());
    }
    out
}

/// A stored tool as the app's own save takes it again: every secret kept (`null`), nothing read.
fn as_input(req: &Req, id: &str) -> Value {
    let raw =
        req.ws.read().key("mcpServers").as_array().and_then(|list| list.iter().find(|entry| entry.text("id") == Some(id)).cloned()).unwrap_or(Value::Null);
    let kept = |map: &Value| Value::Object(map.as_object().map(|map| map.keys().map(|key| (key.clone(), Value::Null)).collect()).unwrap_or_default());
    let mut out = Map::new();
    let mut put = |key: &str, value: Option<Value>| {
        if let Some(value) = value {
            out.insert(key.into(), value);
        }
    };
    put("id", Some(json!(id)));
    put("name", raw.get("name").cloned());
    put("type", raw.get("type").cloned());
    put("enabled", raw.get("enabled").cloned());
    if truth(raw.at("exposure")) {
        put("exposure", Some(raw.at("exposure").clone()));
    }
    if truth(raw.at("backgroundSync")) {
        put("backgroundSync", Some(raw.at("backgroundSync").clone()));
    }
    if raw.at("type") == &json!("stdio") {
        put("command", raw.get("command").cloned());
        put("args", Some(Value::Array(spread(raw.at("args")))));
        put("env", Some(kept(raw.at("env"))));
        if truth(raw.at("cwd")) {
            put("cwd", Some(raw.at("cwd").clone()));
        }
    } else {
        put("url", raw.get("url").cloned());
        put("headers", Some(kept(raw.at("headers"))));
        if truth(raw.at("oauth")) {
            let oauth = raw.at("oauth");
            let mut shown = Map::new();
            if let Some(id) = oauth.get("clientId") {
                shown.insert("clientId".into(), id.clone());
            }
            if let Some(scope) = oauth.get("scope") {
                shown.insert("scope".into(), scope.clone());
            }
            if truth(oauth.at("clientSecret")) {
                shown.insert("clientSecret".into(), Value::Null);
            }
            put("oauth", Some(Value::Object(shown)));
        }
    }
    Value::Object(out)
}

/// What a file of tools holds, before anything is saved.
fn import_preview(req: &Req, json: &Value) -> Result<Vec<Value>> {
    let Some(given) = json.as_str() else { return Err(bad("Give the file's JSON as text.")) };
    let parsed = req.terminal.parse_tools(js::head(given, 1_000_000))?;
    let existing = servers(req);
    Ok(parsed
        .into_iter()
        .map(|server| {
            let line = runs(&server);
            let names = |map: &Value| json!(map.as_object().map(|map| map.keys().cloned().collect::<Vec<_>>()).unwrap_or_default());
            let mut out = Map::new();
            out.insert("name".into(), server.at("name").clone());
            out.insert("kind".into(), json!(if line.is_some() { "command" } else { "web" }));
            match line {
                Some(line) => {
                    out.insert("runs".into(), Value::Array(line));
                    if truth(server.at("cwd")) {
                        out.insert("cwd".into(), server.at("cwd").clone());
                    }
                }
                None => {
                    if let Some(url) = server.get("url") {
                        out.insert("url".into(), url.clone());
                    }
                }
            }
            out.insert("env".into(), names(server.at("env")));
            out.insert("headers".into(), names(server.at("headers")));
            let name = js::string(server.at("name")).to_lowercase();
            out.insert("exists".into(), json!(existing.iter().any(|entry| js::string(entry.at("name")).to_lowercase() == name)));
            Value::Object(out)
        })
        .collect())
}

fn install_targets(api: &mut Api) {
    // Resolve every name on this computer before the write. An older host that would ignore the selection
    // doesn't have this call, so the CLI cannot accidentally install for all.
    api.now("install.targets", |req| {
        let given = req.options(0);
        if given.is_null() {
            return Err(Error::new("Cannot destructure property 'bots' of 'object null' as it is null."));
        }
        let (bots, caller) = (given.get("bots"), given.get("caller"));
        if bots.is_none() && caller.is_some() {
            let known: Vec<String> = req.ws.read().bots().iter().map(|entry| entry.id.clone()).collect();
            let id = caller.map_or(&Value::Null, |caller| caller);
            return if id.as_str().is_some_and(|id| !js::trim(id).is_empty() && known.iter().any(|known| known == id)) {
                Ok(json!([id]))
            } else {
                Err(Error::new("Choose bots on this computer. A selected bot is no longer available."))
            };
        }
        let list = bots.and_then(Value::as_array).filter(|list| !list.is_empty() && list.len() <= 200);
        let Some(list) = list.filter(|_| caller.is_none()) else { return Err(bad("Choose bots with --bot or use --all-bots.")) };
        let mut ids: Vec<Value> = Vec::new();
        for reference in list {
            let id = bot(&req.ws, reference)?.at("id").clone();
            if !ids.contains(&id) {
                ids.push(id);
            }
        }
        Ok(Value::Array(ids))
    });
}

fn tools(api: &mut Api) {
    api.now("tools.list", |req| Ok(Value::Array(servers(req).iter().map(tool_view).collect())));
    api.now("tools.get", |req| Ok(tool_view(&tool(req, req.arg(0))?)));
    // A new tool. `data` is the app's own form: { name, command, args?, cwd?, env? } or { name, url, type?, headers?, oauth? }.
    // A tool that is a program needs `options.agreed: true`.
    api.add("tools.add", |req| async move {
        let data = req.options(0).clone();
        if data.get("id").is_some() {
            return Err(bad("A new tool has no id. Use `tools.edit` to change one."));
        }
        if starts_program(&data) {
            need_agreed(req.arg(1), "A tool with a command")?;
        }
        let id = req.handler("saveMcpServer", vec![data]).await?;
        Ok(tool_view(&tool(&req, &id)?))
    });
    // Changes a tool. `patch` holds only what changes. `env` and `headers` are { NAME: value } to set a value and
    // { NAME: false } to take a name away; every other stored value is kept.
    api.add("tools.edit", |req| async move {
        let found = tool(&req, req.arg(0))?;
        let patch = req.options(1).clone();
        if !patch.is_object() {
            return Err(bad("Give what to change."));
        }
        let id = js::string(found.at("id"));
        let mut input = as_input(&req, &id);
        let merge = |kept: Option<Value>, changes: Option<&Value>, what: &str| -> Result<Option<Value>> {
            let Some(changes) = changes else { return Ok(kept) };
            let Some(changes) = changes.as_object().filter(|_| truth(changes)) else { return Err(bad(format!("Give {what} as names with their values."))) };
            let mut out = kept.and_then(|kept| kept.as_object().cloned()).unwrap_or_default();
            for (name, value) in changes {
                if value == &json!(false) {
                    out.shift_remove(name);
                } else {
                    out.insert(name.clone(), value.clone());
                }
            }
            Ok(Some(Value::Object(out)))
        };
        let Value::Object(fields) = &mut input else { return Err(bad("Give what to change.")) };
        for key in ["name", "command", "args", "cwd", "url", "type", "exposure"] {
            if let Some(value) = patch.get(key) {
                fields.insert(key.into(), value.clone());
            }
        }
        let (key, what) = if fields.get("type") == Some(&json!("stdio")) { ("env", "environment values") } else { ("headers", "headers") };
        match merge(fields.get(key).cloned(), patch.get(key), what)? {
            Some(merged) => fields.insert(key.into(), merged),
            None => fields.shift_remove(key),
        };
        if let Some(oauth) = patch.get("oauth") {
            if oauth.is_null() {
                fields.insert("oauth".into(), Value::Null);
            } else {
                let mut next = fields.get("oauth").filter(|own| !own.is_null()).and_then(|own| own.as_object().cloned()).unwrap_or_default();
                match oauth {
                    Value::Object(more) => next.extend(more.clone()),
                    Value::String(chars) => {
                        for (at, character) in chars.chars().enumerate() {
                            next.insert(at.to_string(), json!(character.to_string()));
                        }
                    }
                    Value::Array(items) => {
                        for (at, item) in items.iter().enumerate() {
                            next.insert(at.to_string(), item.clone());
                        }
                    }
                    _ => {}
                }
                fields.insert("oauth".into(), Value::Object(next));
            }
        }
        if starts_program(&input) {
            let before = tool_view(&found);
            let now: Vec<Value> = std::iter::once(input.at("command").clone()).chain(spread(input.at("args"))).collect();
            let was = before.at("runs").clone();
            let cwd = |value: &Value| if value.is_null() { json!("") } else { value.clone() };
            let same = before.at("kind") == &json!("command")
                && js::stringify(&Value::Array(now)) == js::stringify(&was)
                && cwd(input.at("cwd")) == cwd(before.at("cwd"))
                && crate::coverage::keys_of(patch.at("env")).is_empty();
            if !same {
                need_agreed(req.arg(2), &format!("This change to \"{}\"", js::string(found.at("name"))))?;
            }
        }
        req.handler("saveMcpServer", vec![input]).await?;
        Ok(tool_view(&tool(&req, &json!(id))?))
    });
    api.add("tools.remove", |req| async move {
        let found = tool(&req, req.arg(0))?;
        needs_yes_to_lose(
            req.arg(1),
            &format!("Removing the tool {}, which deletes its stored values and its sign-in,", js::string(found.at("name"))),
            "botkins tools remove",
        )?;
        req.handler("removeMcpServer", vec![found.at("id").clone()]).await?;
        Ok(json!({"removed": found.at("id"), "name": found.at("name")}))
    });
    // Turning on a tool that is a program needs `options.agreed: true`.
    api.add("tools.enable", |req| async move {
        let found = tool(&req, req.arg(0))?;
        let on = req.arg(1) == &json!(true);
        if on && found.at("enabled") == &json!(false) && runs(&found).is_some() {
            need_agreed(req.arg(2), &format!("Turning on \"{}\"", js::string(found.at("name"))))?;
        }
        req.handler("setMcpServerEnabled", vec![found.at("id").clone(), json!(on)]).await?;
        Ok(tool_view(&tool(&req, found.at("id"))?))
    });
    api.add("tools.backgroundSync", |req| async move {
        let target = req.options(0).clone();
        if !target.is_object() {
            return Err(bad("Give { kind, id, setting } for background sync."));
        }
        let (kind, id) = kind_and_id(&req, &target)?;
        req.handler("setBackgroundSync", vec![kind, id, target.at("setting").clone()]).await
    });
    api.add("tools.recordTypes", |req| async move {
        let target = req.options(0).clone();
        if !target.is_object() {
            return Err(bad("Give { kind, id, recordTypes } for record types."));
        }
        let (kind, id) = kind_and_id(&req, &target)?;
        req.handler("setSourceRecordTypes", vec![kind, id, target.at("recordTypes").clone()]).await
    });
    // Connects the tool once and lists what it offers. A tool that is a command is started for it; one that is switched off needs `options.agreed: true`.
    api.add("tools.test", |req| async move {
        let found = tool(&req, req.arg(0))?;
        if found.at("enabled") == &json!(false) && runs(&found).is_some() {
            need_agreed(req.arg(1), &format!("Testing \"{}\"", js::string(found.at("name"))))?;
        }
        let tested = req.handler("testMcpServer", vec![found.at("id").clone()]).await?;
        let mut out = Map::new();
        out.insert("id".into(), found.at("id").clone());
        out.insert("name".into(), found.at("name").clone());
        out.extend(tested.as_object().cloned().unwrap_or_default());
        Ok(Value::Object(out))
    });
    // What a file of tools holds, before anything is saved: each one's name, and what it would start or reach. No value is answered.
    api.now("tools.import.preview", |req| Ok(Value::Array(import_preview(req, req.arg(0))?)));
    // Adds the tools of a file; one that is a program and is new needs `options.agreed: true`.
    api.add("tools.import", |req| async move {
        let listed = import_preview(&req, req.arg(0))?;
        if listed.iter().any(|entry| entry.at("kind") == &json!("command") && entry.at("exists") != &json!(true)) {
            need_agreed(req.arg(1), "This file")?;
        }
        let result = req.handler("importMcpServers", vec![req.arg(0).clone(), view([("bots", req.arg(1).get("bots").cloned())])]).await?;
        let added = result.at("added").as_array().cloned().unwrap_or_default();
        let starts: Vec<Value> = listed
            .iter()
            .filter(|entry| entry.at("kind") == &json!("command") && added.contains(entry.at("name")))
            .map(|entry| {
                view([
                    ("name", Some(entry.at("name").clone())),
                    ("runs", entry.get("runs").cloned()),
                    ("cwd", crate::api::when_set(entry.at("cwd"))),
                    ("env", Some(entry.at("env").clone())),
                ])
            })
            .collect();
        let mut out = result.as_object().cloned().unwrap_or_default();
        out.insert("starts".into(), Value::Array(starts));
        Ok(Value::Object(out))
    });
    api.add("tools.signOut", |req| async move {
        let found = tool(&req, req.arg(0))?;
        needs_yes_to_lose(
            req.arg(1),
            &format!("Signing out of the tool {}, which forgets its sign-in,", js::string(found.at("name"))),
            "botkins tools sign-out",
        )?;
        req.handler("signOutMcpServer", vec![found.at("id").clone()]).await?;
        Ok(tool_view(&tool(&req, found.at("id"))?))
    });
    // Forgets the tool approvals a person gave "for this chat", in one chat or in all of them.
    api.add("tools.forgetApprovals", |req| async move {
        let chat = if req.arg(0).is_null() { Vec::new() } else { vec![json!(text(req.arg(0), 200, "a chat's id")?)] };
        req.handler("clearApprovals", chat).await?;
        Ok(Value::Null)
    });
}

/// `{ kind = "mcp", id }` of a target: a tool is named by its name or id; every other kind gives its id as it is.
fn kind_and_id(req: &Req, target: &Value) -> Result<(Value, Value)> {
    let kind = if target.at("kind").is_null() { json!("mcp") } else { target.at("kind").clone() };
    let id = if kind == json!("mcp") { tool(req, target.at("id"))?.at("id").clone() } else { target.at("id").clone() };
    Ok((kind, id))
}

// ── sign-in ──────────────────────────────────────────────────────────────────────────────────────

/// Starts the sign-in of a tool on the web through a browser on any device, for a tool of the list and for a tool
/// of a plugin. The answer is { session, minutes, id, name }. Nothing of it, the page or the address, reaches the log:
/// the one line the log has is written when the sign-in is done, `call` and the tool's name. The name is the service's
/// own record of the tool, never a word the caller typed.
pub async fn start_tool_sign_in(req: &Req, owner: ToolOwner, id: &str, name: &str, options: &Value, call: &'static str) -> Result<Value> {
    let log = req.terminal.log();
    let name_for_log = name.to_owned();
    let done: Arc<dyn Fn(bool) + Send + Sync> = Arc::new(move |again| {
        let thing = thing_for_log(&json!(name_for_log)).map(|thing| format!(" {thing}")).unwrap_or_default();
        log.info(&format!("Changed from the command line: {call}{thing} (signed in{})", if again { " again" } else { "" }));
    });
    let hold = options.get("hold") == Some(&json!(true));
    let started = req.terminal.signins().start_tool(owner, id, name, hold, done).await?;
    let mut out = started.as_object().cloned().unwrap_or_default();
    out.insert("id".into(), json!(id));
    out.insert("name".into(), json!(name));
    Ok(Value::Object(out))
}

fn sign_in(api: &mut Api) {
    // Starts a tool's sign-in through a browser on any device. The answer is { session, id, name, minutes }; the
    // session's events say the page to open, and it then waits for the address the browser was sent back to.
    api.add("tools.signIn", |req| async move {
        let found = tool(&req, req.arg(0))?;
        if runs(&found).is_some() {
            return Err(bad(format!(
                "{} is a program on this computer. It signs in with its environment values (`botkins tools edit`).",
                js::string(found.at("name"))
            )));
        }
        start_tool_sign_in(&req, ToolOwner::Tools, words(&found, "id"), &js::string(found.at("name")), req.arg(1), "tools.signIn").await
    });
    // The session is read, typed to and ended by its id, for a tool of the list and for a tool of a plugin alike.
    api.add("tools.signIn.read", |req| async move {
        let after = js::to_number(req.arg(1));
        let after = if after.is_finite() && after >= 1.0 { after as u64 } else { 0 };
        req.terminal.signins().read(&js::string(req.arg(0)), after, req.cancel.clone()).await
    });
    api.add("tools.signIn.input", |req| async move {
        req.terminal.signins().input(&js::string(req.arg(0)), req.arg(1)).await?;
        Ok(Value::Null)
    });
    api.add("tools.signIn.cancel", |req| async move { req.terminal.signins().cancel(&js::string(req.arg(0))).await });
    // The second step with no terminal: the address the browser was sent back to. Waits for the end of the sign-in.
    api.add("tools.signIn.answer", |req| async move {
        let found = tool(&req, req.arg(0))?;
        req.terminal.signins().answer_tool(words(&found, "id"), req.arg(1)).await
    });
    // Ends a tool's open sign-in, whoever started it.
    api.add("tools.signIn.end", |req| async move {
        let found = tool(&req, req.arg(0))?;
        let ended = req.terminal.signins().cancel_tool(words(&found, "id")).await?;
        let mut out = Map::new();
        out.insert("id".into(), found.at("id").clone());
        out.insert("name".into(), found.at("name").clone());
        out.extend(ended.as_object().cloned().unwrap_or_default());
        Ok(Value::Object(out))
    });
}

// ── skills ───────────────────────────────────────────────────────────────────────────────────────

async fn skill_list(req: &Req) -> Result<Value> {
    req.handler("skills", vec![]).await
}

/// One skill by its name. Skills of linked folders can differ only by capitals: the exact name wins; otherwise one name must match one skill.
fn skill(all: &[Value], reference: &Value, command: &str) -> Result<Value> {
    let wanted = text(reference, 200, "a skill's name")?;
    let exact: Vec<&Value> = all.iter().filter(|entry| entry.at("name") == &json!(wanted)).collect();
    let lower = wanted.to_lowercase();
    let named = if exact.is_empty() { all.iter().filter(|entry| js::string(entry.at("name")).to_lowercase() == lower).collect() } else { exact };
    if named.len() > 1 {
        return Err(coded(
            "AMBIGUOUS",
            format!("More than one skill is called {wanted}. Give its name exactly as `{command}` shows it, or remove one of the two."),
        ));
    }
    named.first().map(|found| (*found).clone()).ok_or_else(|| coded("NOT_FOUND", format!("There is no skill called {wanted}. See `{command}`.")))
}

fn skills_of(listed: &Value) -> Vec<Value> {
    listed.at("skills").as_array().cloned().unwrap_or_default()
}

async fn skill_named(req: &Req, reference: &Value) -> Result<Value> {
    skill(&skills_of(&skill_list(req).await?), reference, "botkins skills list")
}

fn skills(api: &mut Api) {
    api.add("skills.list", |req| async move { skill_list(&req).await });
    api.add("skills.get", |req| async move {
        let found = skill_named(&req, req.arg(0)).await?;
        // Only a skill that Botkins keeps can be read whole; one from a linked folder is read in its folder.
        // A script command is read with its script: the terminal is the owner's.
        if !truth(found.at("editable")) {
            return Ok(found);
        }
        let name = found.at("name").clone();
        let mut out = found.as_object().cloned().unwrap_or_default();
        out.extend(req.handler("readSkill", vec![name.clone()]).await?.as_object().cloned().unwrap_or_default());
        if found.at("command") == &json!("script") {
            let script = req.handler("skills.readScript", vec![name]).await?;
            out.insert("script".into(), script.at("script").clone());
        }
        Ok(Value::Object(out))
    });
    // A script command as it will be saved, and the revision that a yes for it names. Nothing is saved.
    api.add("skills.review", |req| async move {
        let data = req.options(0).clone();
        let cleaned = clean_script_command(&data)?;
        let listed = skills_of(&skill_list(&req).await?);
        let found = listed.iter().find(|entry| entry.at("name") == cleaned.at("name"));
        let existing = found.is_some_and(|found| found.at("command") == &json!("script"));
        let mut given = data.clone();
        if existing
            && data.get("hint").is_none()
            && data.get("options").is_none()
            && let (Some(found), Value::Object(map)) = (found, &mut given)
        {
            map.insert("hint".into(), found.at("hint").clone());
            map.insert("options".into(), found.at("options").clone());
        }
        let fields = clean_script_command(&given)?;
        let name = js::string(fields.at("name"));
        req.terminal.scripts().assert_name(&name, existing.then_some(name.as_str())).await?;
        let mut out = fields.as_object().cloned().unwrap_or_default();
        out.insert("existing".into(), json!(existing));
        let mut for_revision = fields.clone();
        if existing {
            out.insert("original".into(), json!(name));
            for_revision["original"] = json!(name);
        }
        out.insert("revision".into(), json!(script_revision(&for_revision)?));
        let runs_on = req.terminal.scripts().what_runs(&name);
        if !runs_on.is_empty() {
            out.insert("alsoRunsOn".into(), json!(runs_on));
        }
        Ok(Value::Object(out))
    });
    // A script command, or with `original` a change to one. It runs on this computer whenever a person types it, so the
    // caller shows the person the whole script (`skills.review`) and gets a yes: `options` is { agreed: true, revision }.
    api.add("skills.saveScript", |req| async move {
        let data = req.options(0).clone();
        let options = req.arg(1);
        if options.get("agreed") != Some(&json!(true)) {
            return Err(coded(
                "NEEDS_YES",
                "A script command runs a script on this computer each time a person types it. Show the person the whole script (`skills.review` gives it, with its revision), and give `{ \"agreed\": true, \"revision\": \"<its revision>\" }` as the last argument (on the command line, `--yes --revision <it>`).",
            ));
        }
        let revision = options.at("revision");
        let Some(given) = revision.as_str() else { return Err(not_that_revision()) };
        if given != script_revision(&data)? {
            return Err(not_that_revision());
        }
        let name = req.handler("skills.saveScript", vec![data]).await?;
        skill(&skills_of(&skill_list(&req).await?), &name, "botkins skills list")
    });
    // A new skill, or with `original` a change to one: { name, description, instructions, original? }.
    api.add("skills.save", |req| async move {
        let name = req.handler("saveSkill", vec![req.options(0).clone()]).await?;
        skill(&skills_of(&skill_list(&req).await?), &name, "botkins skills list")
    });
    api.add("skills.remove", |req| async move {
        let found = skill_named(&req, req.arg(0)).await?;
        req.handler("removeSkill", vec![found.at("name").clone()]).await?;
        Ok(json!({"removed": found.at("name")}))
    });
    api.add("skills.enable", |req| async move {
        let found = skill_named(&req, req.arg(0)).await?;
        req.handler("setSkillEnabled", vec![found.at("name").clone(), json!(req.arg(1) == &json!(true))]).await?;
        skill(&skills_of(&skill_list(&req).await?), found.at("name"), "botkins skills list")
    });
    // Adds a skill folder, or a folder of skills, by its full path on this computer. A plugin folder is refused here: it can
    // run commands, and this call shows nothing before it links.
    api.add("skills.addFolder", |req| async move {
        let folder = text(req.arg(0), 4000, "a folder's full path")?;
        let given = view([("plugins", Some(json!(false))), ("bots", req.arg(1).get("bots").cloned())]);
        match req.handler("addSkillFolderAt", vec![json!(folder), given]).await {
            // The plugins' own command takes such a folder: it shows what the plugin would run, and one that runs commands goes on only after a yes.
            Err(error) if error.message().contains("This folder is a plugin") => {
                Err(bad(format!("{} Add it with `botkins plugins add-folder`, which shows what it runs first.", error.message())))
            }
            other => other,
        }
    });
    api.add("skills.removeFolder", |req| async move {
        let folders = skill_list(&req).await?;
        let wanted = req.arg(0);
        let found = ["folders", "plugins"]
            .iter()
            .flat_map(|key| folders.at(key).as_array().cloned().unwrap_or_default())
            .find(|entry| entry.at("id") == wanted || entry.at("path") == wanted);
        let Some(found) = found else { return Err(coded("NOT_FOUND", "No linked folder has that id or path. See `botkins skills folders`.")) };
        req.handler("removeSkillFolder", vec![found.at("id").clone()]).await?;
        Ok(json!({"removed": found.at("id"), "path": found.at("path")}))
    });
}

fn not_that_revision() -> Error {
    bad("The revision is not the one of this script. Run `skills.review` for the script that is to be saved, show it to the person, and give its revision.")
}

// ── what a bot has of them ───────────────────────────────────────────────────────────────────────

/// The skills a bot has, in the order a session takes them: learned, template, private market installs, then shared skills.
fn bot_skill_rows(shared: &[Value], entry: &Value) -> Vec<Value> {
    let named = |skill: &Value, rest: Value| {
        let mut out = Map::new();
        for key in ["name", "description"] {
            if let Some(value) = skill.get(key) {
                out.insert(key.to_owned(), value.clone());
            }
        }
        out.extend(rest.as_object().cloned().unwrap_or_default());
        Value::Object(out)
    };
    let list = |value: &Value| value.as_array().cloned().unwrap_or_default();
    let learned: Vec<Value> = list(entry.at("learnedSkills"))
        .iter()
        .filter(|skill| skill.at("measure").at("status") != &json!("retired") && truth(skill))
        .map(|skill| named(skill, json!({"enabled": true, "shared": null, "learned": true})))
        .collect();
    let mut own: Vec<Value> = learned.iter().map(|skill| skill.at("name").clone()).collect();
    let bundled: Vec<Value> = list(entry.at("bundle").at("skills"))
        .iter()
        .filter(|skill| !own.contains(skill.at("name")))
        .map(|skill| named(skill, json!({"enabled": true, "shared": null})))
        .collect();
    own.extend(bundled.iter().map(|skill| skill.at("name").clone()));
    let market: Vec<Value> = list(entry.at("catalogSkills"))
        .iter()
        .filter(|skill| !own.contains(skill.at("name")))
        .map(|skill| named(skill, json!({"enabled": true, "shared": null, "market": true})))
        .collect();
    own.extend(market.iter().map(|skill| skill.at("name").clone()));
    let rest: Vec<Value> = shared
        .iter()
        .filter(|skill| !truth(skill.at("command")) && !own.contains(skill.at("name")))
        .map(|skill| {
            let mut out = Map::new();
            out.insert("name".into(), skill.at("name").clone());
            if let Some(about) = skill.get("description") {
                out.insert("description".into(), about.clone());
            }
            out.insert("enabled".into(), json!(skill.at("enabled") != &json!(false)));
            out.insert("shared".into(), skill.clone());
            Value::Object(out)
        })
        .collect();
    learned.into_iter().chain(bundled).chain(market).chain(rest).collect()
}

fn strings(value: &Value) -> Vec<Value> {
    value.as_array().cloned().unwrap_or_default()
}

/// Which workspace tools and skills and which bundled skills a bot has on.
async fn bot_tools(req: &Req, entry: &Value) -> Result<Value> {
    let overrides = entry.at("mcpExposure");
    let off = strings(entry.at("mcpOff"));
    let tools: Vec<Value> = servers(req)
        .iter()
        .map(|server| {
            let own = overrides.at(&js::string(server.at("id"))).as_str().filter(|own| EXPOSURES.contains(own)).map(str::to_owned);
            let mut out = Map::new();
            out.insert("id".into(), server.at("id").clone());
            out.insert("name".into(), server.at("name").clone());
            out.insert("on".into(), json!(!off.contains(server.at("id"))));
            out.insert("enabled".into(), json!(server.at("enabled") != &json!(false)));
            let exposure = own
                .as_deref()
                .map(|own| json!(own))
                .or_else(|| truth(server.at("exposure")).then(|| server.at("exposure").clone()))
                .unwrap_or_else(|| json!("direct"));
            out.insert("exposure".into(), exposure);
            if let Some(own) = own {
                out.insert("exposureOverride".into(), json!(own));
            }
            Value::Object(out)
        })
        .collect();
    let listed = skills_of(&skill_list(req).await?);
    let skills_off = strings(entry.at("skillsOff"));
    let skills: Vec<Value> = bot_skill_rows(&listed, entry)
        .iter()
        .map(|item| {
            let mut out = Map::new();
            out.insert("name".into(), item.at("name").clone());
            out.insert("on".into(), json!(!skills_off.contains(item.at("name"))));
            out.insert("enabled".into(), item.at("enabled").clone());
            if truth(item.at("market")) {
                out.insert("market".into(), json!(true));
            } else if !truth(item.at("shared")) {
                out.insert("bundled".into(), json!(true));
            }
            Value::Object(out)
        })
        .collect();
    Ok(json!({"id": entry.at("id"), "name": entry.at("name"), "tools": tools, "skills": skills}))
}

/// `names(value, what)`: a list of names, trimmed; nothing when none was given.
fn names(given: Option<&Value>, what: &str) -> Result<Option<Vec<Value>>> {
    let Some(given) = given else { return Ok(None) };
    let list = given.as_array().filter(|list| list.iter().all(|item| item.as_str().is_some_and(|item| !js::trim(item).is_empty())));
    let Some(list) = list else { return Err(bad(format!("{what} are a list of names."))) };
    Ok(Some(list.iter().map(|item| json!(js::trim(item.as_str().unwrap_or("")))).collect()))
}

/// The ids a bot has off after a change: what it had, minus what is turned on, plus what is turned off, each once.
fn off(now: &[Value], turn_off: Option<Vec<Value>>, turn_on: Option<Vec<Value>>) -> Value {
    let on = turn_on.unwrap_or_default();
    let mut out: Vec<Value> = Vec::new();
    for item in now.iter().filter(|item| !on.contains(item)).chain(turn_off.unwrap_or_default().iter()) {
        if !out.contains(item) {
            out.push(item.clone());
        }
    }
    Value::Array(out)
}

/// A project by its id, or by its name when exactly one has it. No command is named in a refusal.
fn project(req: &Req, reference: &Value) -> Result<Value> {
    let wanted = text(reference, 200, "a project's name or id")?;
    let all = req.ws.read().docs(Docs::Projects).to_vec();
    if let Some(found) = all.iter().find(|entry| entry.text("id") == Some(wanted.as_str())) {
        return Ok(found.clone());
    }
    let lower = wanted.to_lowercase();
    let named: Vec<&Value> = all.iter().filter(|entry| js::string(entry.at("name")).to_lowercase() == lower).collect();
    if named.len() > 1 {
        return Err(coded("AMBIGUOUS", format!("More than one project is called {wanted}. Use its id.")));
    }
    named.first().map(|found| (*found).clone()).ok_or_else(|| coded("NOT_FOUND", format!("There is no project called {wanted}.")))
}

/// Which projects a bot may use.
fn access(req: &Req, entry: &Value) -> Value {
    let own = entry.at("access");
    let all = req.ws.read().docs(Docs::Projects).to_vec();
    let projects: Vec<Value> = strings(own.at("projects"))
        .iter()
        .map(|id| {
            let name = all
                .iter()
                .find(|project| project.at("id") == id)
                .map(|project| project.at("name").clone())
                .filter(|name| !name.is_null())
                .unwrap_or_else(|| id.clone());
            json!({"id": id, "name": name})
        })
        .collect();
    // One switch in Preferences gives every bot every project, whatever its own list says.
    let every = req.ws.read().key("settings").at("access").at("allBots") != &json!(false);
    json!({"id": entry.at("id"), "name": entry.at("name"), "all": own.at("all") == &json!(true), "projects": projects, "everyBot": every})
}

fn bot_calls(api: &mut Api) {
    // What a bot has on and off: each tool and each skill, by name.
    api.add("bots.tools", |req| async move {
        let found = bot(&req.ws, req.arg(0))?;
        bot_tools(&req, &found).await
    });
    // Turns tools and skills on and off for one bot: { toolsOn?, toolsOff?, toolsExposure?, skillsOn?, skillsOff? }.
    api.add("bots.tools.set", |req| async move {
        let found = bot(&req.ws, req.arg(0))?;
        let patch = req.arg(1).clone();
        if !patch.is_object() {
            return Err(bad("Give what to turn on and off."));
        }
        let tool_ids = |list: Option<&Value>| -> Result<Option<Vec<Value>>> {
            let Some(listed) = names(list, "Tools")? else { return Ok(None) };
            listed.iter().map(|name| tool(&req, name).map(|found| found.at("id").clone())).collect::<Result<Vec<_>>>().map(Some)
        };
        let mut next = Map::new();
        if patch.get("toolsOn").is_some() || patch.get("toolsOff").is_some() {
            let turn_off = tool_ids(patch.get("toolsOff"))?;
            let turn_on = tool_ids(patch.get("toolsOn"))?;
            next.insert("mcpOff".into(), off(&strings(found.at("mcpOff")), turn_off, turn_on));
        }
        if let Some(exposure) = patch.get("toolsExposure") {
            let Some(exposure) = exposure.as_object().filter(|_| truth(exposure)) else {
                return Err(bad("Give toolsExposure as a map of tool name to direct, deferred, codemode, or default."));
            };
            let mut by_id = Map::new();
            for (name, value) in exposure {
                let target = tool(&req, &json!(name))?;
                let clean = if value.is_null() || value == &json!("") { None } else { Some(js::trim(&js::string(value)).to_lowercase()) };
                if let Some(clean) = clean.as_deref().filter(|clean| *clean != "default" && !EXPOSURES.contains(clean)) {
                    let _ = clean;
                    return Err(bad("Choose direct, deferred, codemode, or default for exposure."));
                }
                by_id.insert(js::string(target.at("id")), clean.filter(|clean| clean != "default").map_or(Value::Null, Value::from));
            }
            next.insert("mcpExposure".into(), Value::Object(by_id));
        }
        if patch.get("skillsOn").is_some() || patch.get("skillsOff").is_some() {
            let rows = bot_skill_rows(&skills_of(&skill_list(&req).await?), &found);
            let command = format!("botkins bots skills {}", js::string(found.at("id")));
            let skill_names = |list: Option<&Value>| -> Result<Option<Vec<Value>>> {
                let Some(listed) = names(list, "Skills")? else { return Ok(None) };
                listed.iter().map(|name| skill(&rows, name, &command).map(|found| found.at("name").clone())).collect::<Result<Vec<_>>>().map(Some)
            };
            let turn_off = skill_names(patch.get("skillsOff"))?;
            let turn_on = skill_names(patch.get("skillsOn"))?;
            next.insert("skillsOff".into(), off(&strings(found.at("skillsOff")), turn_off, turn_on));
        }
        req.handler("setBotIntegrations", vec![found.at("id").clone(), Value::Object(next)]).await?;
        let again = bot(&req.ws, found.at("id"))?;
        bot_tools(&req, &again).await
    });
    // Per-bot tool policy grouped by family (`botkins bots tools list <bot>`).
    api.add("bots.toolPolicy.list", |req| async move {
        let found = bot(&req.ws, req.arg(0))?;
        let summary = req.handler("botTools", vec![found.at("id").clone()]).await?;
        let mut out = Map::new();
        out.insert("id".into(), found.at("id").clone());
        out.insert("name".into(), found.at("name").clone());
        out.extend(summary.as_object().cloned().unwrap_or_default());
        Ok(Value::Object(out))
    });
    // Sets a bot's tool policy for a family or tool (`botkins bots tools set <bot> <family|tool> <always|deferred|off>`).
    api.add("bots.toolPolicy.set", |req| async move {
        let found = bot(&req.ws, req.arg(0))?;
        let target = text(req.arg(1), 120, "a tool name or family")?;
        let setting =
            if req.has(2) && req.arg(2).is_null() { None } else { Some(text(req.arg(2), 32, "a setting (always, deferred, off, or default)")?.to_lowercase()) };
        if setting.as_deref().is_some_and(|setting| !["always", "deferred", "off", "default"].contains(&setting)) {
            return Err(bad("Setting must be always, deferred, off, or default."));
        }
        let options = if req.arg(3).is_object() || req.arg(3).is_array() { req.arg(3).clone() } else { json!({}) };
        let summary = req
            .handler("setBotToolPolicy", vec![found.at("id").clone(), json!(target), setting.clone().map_or(Value::Null, Value::from), options])
            .await
            .map_err(|error| bad(error.message()))?;
        let mut out = Map::new();
        out.insert("id".into(), found.at("id").clone());
        out.insert("name".into(), found.at("name").clone());
        out.insert("target".into(), json!(target));
        out.insert("setting".into(), json!(setting.unwrap_or_else(|| "default".into())));
        out.extend(summary.as_object().cloned().unwrap_or_default());
        Ok(Value::Object(out))
    });
    // Which projects a bot may use.
    api.now("bots.access", |req| Ok(access(req, &bot(&req.ws, req.arg(0))?)));
    // Sets which projects a bot may use: { all: true }, or { projects: [name or id…] }.
    api.add("bots.access.set", |req| async move {
        let found = bot(&req.ws, req.arg(0))?;
        let change = req.arg(1);
        if !change.is_object() {
            return Err(bad("Give `all`, or the projects."));
        }
        let ids = names(change.get("projects"), "Projects")?
            .unwrap_or_default()
            .iter()
            .map(|name| project(&req, name).map(|found| found.at("id").clone()))
            .collect::<Result<Vec<_>>>()?;
        let all = change.at("all") == &json!(true);
        req.handler("setBotAccess", vec![found.at("id").clone(), json!({"all": all, "projects": if all { json!([]) } else { Value::Array(ids) }})]).await?;
        Ok(access(&req, &bot(&req.ws, found.at("id"))?))
    });
    // What a bot's chat offers when a person types "/": its commands, skills and tools, as the model's own runtime lists them.
    api.add("bots.menu", |req| async move {
        let found = bot(&req.ws, req.arg(0))?;
        req.handler("catalog", vec![found.at("id").clone(), Value::Null, json!(req.arg(1) == &json!(true))]).await
    });
    // The folders of this computer that a person may choose from: the home folder and plugged-in disks.
    api.add("folders.list", |req| async move {
        let path = req.arg(0);
        let given = if path.is_null() || path == &json!("") { vec![] } else { vec![json!(text(path, 4000, "a folder's full path")?)] };
        req.handler("listFolders", given).await
    });
}
