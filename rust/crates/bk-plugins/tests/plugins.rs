//! `plugins.mjs` against what Node answers: one computer with a vault, bots and a sign-in store that are made up, and a local marketplace.
#![cfg(unix)]

mod common;

use std::collections::HashSet;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicI64, Ordering};
use std::sync::{Arc, Mutex};

use async_trait::async_trait;
use bk_base::{Error, Json, Map, Result, Value, js, json};
use bk_plugins::plugin_catalog::Templates;
use bk_plugins::plugin_sources::{Fetch, Reply};
use bk_plugins::plugins::{LinkedFolder, PluginHost, Plugins, SessionOptions, SignInOptions, Verify};
use common::{expand_deep, golden, same, shrink};

/// The same place as the generator made, since a plugin's place is part of what is read of it.
const ROOT: &str = "/tmp/bk-plugins-golden-plugins";

/// What Node says each of its harnesses loads of a plugin, and what is said here, where there is one.
const LOADS: (&str, &str) = (
    "The Botkins harness loads skills, slash commands and subagent profiles. Both built-in harnesses and Pi support plugin hooks and MCP servers. Copilot loads skills, agents and commands and can run command hooks and MCP servers. Direct Claude, Codex, OpenCode and ACP sessions use plugin skills only.",
    "Bots use its skills, slash commands and subagent profiles, and Botkins runs its hooks and MCP servers.",
);

fn as_node_says(value: Value) -> Value {
    serde_json::from_str(&js::stringify(&value).replace(LOADS.1, LOADS.0)).expect("JSON again")
}

#[derive(Default)]
struct Computer {
    bots: Vec<String>,
    locked: bool,
    vault_broken: bool,
    signed: HashSet<String>,
    links: Vec<LinkedFolder>,
    sign_in_fails: bool,
    /// ref → (value, owner), in the order they were put.
    items: Vec<(String, String, String)>,
    counter: usize,
    events: Vec<String>,
}

struct Fake {
    dir: PathBuf,
    state: Mutex<Computer>,
}

impl Fake {
    fn state(&self) -> std::sync::MutexGuard<'_, Computer> {
        self.state.lock().unwrap()
    }
    fn log(&self, line: String) {
        self.state().events.push(line);
    }
    fn take_events(&self) -> Vec<String> {
        std::mem::take(&mut self.state().events)
    }
}

#[async_trait]
impl PluginHost for Fake {
    fn dir(&self) -> PathBuf {
        self.dir.clone()
    }
    fn bot_ids(&self) -> Vec<String> {
        self.state().bots.clone()
    }
    fn vault_locked(&self) -> bool {
        self.state().locked
    }
    fn vault_get(&self, reference: &str) -> Result<Value> {
        let state = self.state();
        if state.vault_broken {
            return Err(Error::new("The vault is broken."));
        }
        Ok(state.items.iter().find(|(known, _, _)| known == reference).map_or(Value::Null, |(_, value, _)| Value::from(value.as_str())))
    }
    fn vault_put(&self, value: &str, label: &str, kind: &str, owner: &str) -> Result<String> {
        let mut state = self.state();
        state.counter += 1;
        let reference = format!("ref-{}", state.counter);
        state.items.push((reference.clone(), value.to_owned(), owner.to_owned()));
        state.events.push(format!("vault.put {reference} {label} {kind} {owner} length={}", js::len(value)));
        Ok(reference)
    }
    fn vault_has(&self, reference: &str) -> bool {
        self.state().items.iter().any(|(known, _, _)| known == reference)
    }
    fn vault_remove(&self, reference: &str) {
        let mut state = self.state();
        state.items.retain(|(known, _, _)| known != reference);
        state.events.push(format!("vault.remove {reference}"));
    }
    fn vault_prune(&self, owner: &str, keep: &HashSet<String>) {
        let mut state = self.state();
        let gone: Vec<String> =
            state.items.iter().filter(|(reference, _, kept)| kept == owner && !keep.contains(reference)).map(|(reference, _, _)| reference.clone()).collect();
        state.items.retain(|(reference, _, _)| !gone.contains(reference));
        let mut kept: Vec<&String> = keep.iter().collect();
        kept.sort();
        let kept: Vec<&str> = kept.into_iter().map(String::as_str).collect();
        state.events.push(format!("vault.prune {owner} keep={} removed={}", kept.join(","), gone.join(",")));
    }
    fn linked_folders(&self) -> Vec<LinkedFolder> {
        self.state().links.clone()
    }
    fn remove_folder(&self, id: &str) {
        let mut state = self.state();
        state.events.push(format!("removeFolder {id}"));
        state.links.retain(|link| link.id != id);
    }
    fn notify(&self) {
        self.log("notify".into());
    }
    fn release_server_sessions(&self, plugin_id: Option<&str>) {
        self.log(format!("release {}", plugin_id.unwrap_or("all")));
    }
    async fn forget_plugin(&self, id: &str) {
        self.log(format!("forgetPlugin {id}"));
    }
    fn mcp_token(&self, id: &str, name: &str, _config: &Value) -> Option<Value> {
        (!name.starts_with("plugin_p-leak")).then(|| Value::from(format!("mcp-token:{id}")))
    }
    fn plugin_note(&self, chat_id: &str, line: &str) {
        self.log(format!("note {chat_id} {line}"));
    }
    fn hill_climber_enabled(&self, bot_id: &str) -> bool {
        bot_id == "b1"
    }
    fn oauth_status(&self, server: &Value) -> Value {
        json!({ "signedIn": self.state().signed.contains(server.text("id").unwrap_or_default()) })
    }
    fn oauth_cancel(&self, id: &str) {
        self.log(format!("oauth.cancel {id}"));
    }
    fn oauth_entry(&self, server: &Value) -> String {
        format!("oauth:{}", server.text("id").unwrap_or_default())
    }
    async fn oauth_sign_out(&self, server: &Value) -> Result<()> {
        let id = server.text("id").unwrap_or_default();
        self.state().signed.remove(id);
        self.log(format!("oauth.signOut {id}"));
        Ok(())
    }
    fn oauth_answer(&self, id: &str, address: &str) {
        self.log(format!("oauth.answer {id} {address}"));
    }
    async fn oauth_sign_in(&self, server: &Value, client: Option<Value>, options: &SignInOptions) -> Result<()> {
        let id = server.text("id").unwrap_or_default();
        let rest: Vec<&String> = options.values.keys().collect();
        let rest: Vec<&str> = rest.into_iter().map(String::as_str).collect();
        self.log(format!("oauth.signIn {id} client={} rest={}", js::stringify(&client.unwrap_or(Value::Null)), rest.join(",")));
        if self.state().sign_in_fails {
            return Err(Error::new("Sign-in failed."));
        }
        self.state().signed.insert(id.to_owned());
        Ok(())
    }
    async fn oauth_token(&self, server: &Value, options: &Value) -> Result<Value> {
        self.log(format!("oauth.token {} {}", server.text("id").unwrap_or_default(), js::stringify(options)));
        Ok(Value::from(format!("token:{}", server.text("name").unwrap_or_default())))
    }
    fn oauth_read(&self, server: &Value) -> Option<Value> {
        let name = server.text("name").unwrap_or_default();
        self.state()
            .signed
            .contains(server.text("id").unwrap_or_default())
            .then(|| json!({ "accessToken": format!("at-{name}"), "refreshToken": format!("rt-{name}") }))
    }
    fn warn(&self, line: &str) {
        self.log(format!("warn {line}"));
    }
}

/// A network that answers nothing.
struct Nothing;

#[async_trait]
impl Fetch for Nothing {
    async fn get(&self, _url: &str, _accept_json: bool, _etag: Option<&str>, _limit: u64) -> Result<Reply> {
        Ok(Reply { status: 404, etag: None, content_length: None, location: None, body: Vec::new() })
    }
}

/// The templates that come with the app are checked as an imported one is; here that keeps the fields a template is made of.
struct Bundled;

impl Templates for Bundled {
    fn parse_file(&self, _text: &str, _versions: &[i64]) -> Result<Value> {
        Err(Error::new("No template file is read here."))
    }
    fn fields(&self, data: &Value) -> Result<Value> {
        let summary = if bk_base::json::truthy(data.at("summary")) { Value::from(js::trim(data.text("summary").unwrap_or_default())) } else { Value::from("") };
        let mut out = json!({ "name": data.at("name"), "role": data.at("role"), "summary": summary, "instructions": data.at("instructions") });
        for key in ["look", "bundle", "requires"] {
            if data.get(key).is_some() {
                out[key] = data.at(key).clone();
            }
        }
        Ok(out)
    }
}

fn placed(value: &Value) -> Value {
    let mut text = js::stringify(value);
    for root in [format!("/private{ROOT}"), ROOT.to_owned()] {
        text = text.replace(&root, "<root>");
    }
    serde_json::from_str(&text).unwrap()
}

fn lay(files: &Value) {
    for (name, content) in files.as_object().unwrap() {
        let path = Path::new(ROOT).join(name);
        std::fs::create_dir_all(path.parent().unwrap()).unwrap();
        std::fs::write(path, content.as_str().unwrap()).unwrap();
    }
}

fn unlock(folder: &str) {
    assert!(std::process::Command::new("chmod").args(["-R", "u+w", folder]).status().unwrap().success());
}

/// `@@rev:<id>` is the revision last looked at, `@@many` a list of keys, `@@repeat` a long text.
fn expand(value: &Value, revisions: &Map) -> Value {
    match value {
        Value::String(text) => match text.strip_prefix("@@rev:") {
            Some(id) => revisions.get(id).cloned().unwrap_or(Value::Null),
            None => expand_deep(value),
        },
        Value::Array(list) => Value::Array(list.iter().map(|item| expand(item, revisions)).collect()),
        Value::Object(map) => match map.get("@@many").and_then(Value::as_u64) {
            Some(count) => Value::Object((0..count).map(|index| (format!("k{index}"), Value::from("x"))).collect()),
            None => Value::Object(map.iter().map(|(key, item)| (key.clone(), expand(item, revisions))).collect()),
        },
        other => other.clone(),
    }
}

fn outcome(result: Result<Value>) -> Value {
    match result {
        Ok(Value::Null) => json!({}),
        Ok(value) => json!({ "ok": shrink(as_node_says(value)) }),
        Err(error) => json!({ "error": error.message() }),
    }
}

fn snapshots(dir: &Path) -> Value {
    let base = dir.join("plugin-marketplace/plugins");
    if !base.exists() {
        return Value::Null;
    }
    let names = |path: &Path| {
        let mut names: Vec<String> = std::fs::read_dir(path).unwrap().map(|entry| entry.unwrap().file_name().to_string_lossy().into_owned()).collect();
        names.sort();
        names
    };
    Value::Array(
        names(&base)
            .into_iter()
            .map(|name| Value::from(format!("{name}: {}", names(&base.join(&name)).iter().map(|revision| js::head(revision, 8)).collect::<Vec<_>>().join(","))))
            .collect(),
    )
}

fn session_value(session: &bk_plugins::plugins::PluginSession) -> Value {
    let spec = &session.session;
    let mut servers = Map::new();
    for (name, server) in &spec.mcp_servers {
        let mut shown = Map::new();
        for key in ["type", "url", "headers", "oauthId"] {
            if let Some(found) = server.get(key) {
                shown.insert(key.into(), found.clone());
            }
        }
        shown.insert("local".into(), Value::Bool(bk_base::json::truthy(server.at("command"))));
        servers.insert(name.clone(), Value::Object(shown));
    }
    json!({
        "directories": spec.directories.iter().map(|path| path.to_string_lossy().into_owned()).collect::<Vec<_>>(),
        "servers": servers,
        "origins": spec.server_origins,
        "hooks": spec.hooks.names(),
        "ids": spec.ids,
        "tokens": session.server_tokens,
    })
}

#[tokio::test(flavor = "multi_thread")]
async fn the_installed_plugins_are_kept_as_node_keeps_them() {
    let golden = golden("plugins");
    assert_eq!(golden.text("root"), Some(ROOT));
    let _ = std::fs::remove_dir_all(ROOT);
    let dir = Path::new(ROOT).join("ws");
    std::fs::create_dir_all(&dir).unwrap();
    lay(golden.at("files"));
    let host = Arc::new(Fake { dir: dir.clone(), state: Mutex::new(Computer { bots: vec!["b1".into(), "b2".into(), "b3".into()], ..Computer::default() }) });
    let clock = Arc::new(AtomicI64::new(5_000_000));
    let mut plugins: Option<Plugins> = None;
    let mut revisions = Map::new();
    let mut last_state = Value::Null;
    for (index, op) in golden.list("ops").iter().enumerate() {
        let kind = op.text("op").unwrap();
        host.take_events();
        let mut record = op.clone();
        let mut out: Option<Value> = None;
        let mut snapshot_list: Option<Value> = None;
        match kind {
            "clock" => clock.store(op.whole("at").unwrap(), Ordering::SeqCst),
            "ws" => {
                let mut state = host.state();
                if let Some(bots) = op.get("bots") {
                    state.bots = bots.as_array().unwrap().iter().map(|id| id.as_str().unwrap().to_owned()).collect();
                }
                if let Some(locked) = op.flag("locked") {
                    state.locked = locked;
                }
                if let Some(broken) = op.flag("vaultBroken") {
                    state.vault_broken = broken;
                }
                if let Some(fails) = op.flag("signInFails") {
                    state.sign_in_fails = fails;
                }
                if let Some(links) = op.get("links") {
                    state.links = links
                        .as_array()
                        .unwrap()
                        .iter()
                        .map(|link| LinkedFolder { id: link.text("id").unwrap().into(), path: format!("{ROOT}/{}", link.text("path").unwrap()) })
                        .collect();
                }
                if let Some(signed) = op.get("signed") {
                    state.signed = signed.as_array().unwrap().iter().map(|id| id.as_str().unwrap().to_owned()).collect();
                }
            }
            "patch" => {
                let path = dir.join("plugins.json");
                let mut rows: Value = serde_json::from_str(&std::fs::read_to_string(&path).unwrap()).unwrap();
                for patch in op.list("rows") {
                    let row = rows.as_array_mut().unwrap().iter_mut().find(|row| row.at("preview").text("id") == patch.text("id")).unwrap();
                    for (key, value) in patch.at("set").as_object().into_iter().flatten() {
                        row[key.as_str()] = value.clone();
                    }
                    for key in patch.list("drop") {
                        row.as_object_mut().unwrap().shift_remove(key.as_str().unwrap());
                    }
                    for (key, value) in patch.at("preview").as_object().into_iter().flatten() {
                        row["preview"][key.as_str()] = value.clone();
                    }
                }
                std::fs::write(path, js::stringify(&rows)).unwrap();
            }
            "file" => lay(op.at("files")),
            "tamper" => {
                let current = plugins.as_ref().unwrap();
                let folder = current
                    .records()
                    .iter()
                    .find(|row| row.at("preview").text("id") == op.text("id"))
                    .and_then(|row| row.text("folder").map(str::to_owned))
                    .unwrap();
                unlock(&folder);
                if op.yes("remove") {
                    std::fs::remove_dir_all(&folder).unwrap();
                } else {
                    std::fs::write(Path::new(&folder).join(op.text("file").unwrap()), op.text("text").unwrap()).unwrap();
                }
            }
            "restart" => {
                let clock = clock.clone();
                let made = Plugins::with_clock(host.clone(), Arc::new(Nothing), Arc::new(Bundled), Arc::new(move || clock.load(Ordering::SeqCst))).unwrap();
                made.settled().await;
                tokio::time::sleep(std::time::Duration::from_millis(20)).await;
                plugins = Some(made);
                snapshot_list = Some(snapshots(&dir));
            }
            "call" => {
                let current = plugins.as_ref().unwrap();
                let args: Vec<Value> = op.list("args").iter().map(|arg| expand(arg, &revisions)).collect();
                let arg = |at: usize| args.get(at).cloned().unwrap_or(Value::Null);
                let verify: Option<Verify> = op.text("verify").map(|how| {
                    let fail = how == "fail";
                    Arc::new(move || if fail { Err(Error::new("Not allowed.")) } else { Ok(()) }) as Verify
                });
                let verify = verify.as_ref();
                let server = |at: usize| current.oauth_tools().get(at).cloned();
                let method = op.text("method").unwrap();
                let result: Result<Value> = match method {
                    "catalog" => {
                        let catalog = current.catalog();
                        match args[0].as_str().unwrap() {
                            "addMarketplace" => catalog.add_marketplace(&args[1]).await,
                            "refresh" => catalog.refresh().await,
                            "removeMarketplace" => catalog.remove_marketplace(&args[1]).await.map(|()| Value::Null),
                            other => panic!("no catalog method {other}"),
                        }
                    }
                    "list" => Ok(Value::Array(current.list())),
                    "browse" => current.browse(&arg(0)).await,
                    "preview" => {
                        let result = current.preview(&arg(0)).await;
                        if let Ok(preview) = &result
                            && let Some(revision) = preview.get("revision")
                        {
                            revisions.insert(js::string(&arg(0)), revision.clone());
                        }
                        result
                    }
                    "install" => current.install(&arg(0), &arg(1), verify).await,
                    "addFolder" => current.add_folder(&arg(0), &arg(1)).await,
                    "configure" => current.configure(&arg(0), &arg(1), verify).await.map(|()| Value::Null),
                    "setBots" => current.set_bots(&arg(0), &arg(1), &arg(2)).await.map(|()| Value::Null),
                    "restoreBots" => {
                        let saved = arg(1);
                        current.restore_bots(&arg(0), saved.at("previous"), saved.at("next"), args.get(2)).await.map(|()| Value::Null)
                    }
                    "setEnabled" => current.set_enabled(&arg(0), &arg(1), &arg(2), verify).await.map(|()| Value::Null),
                    "update" => current.update(&arg(0), &arg(1), verify).await,
                    "uninstall" => current.uninstall(&arg(0), verify).await.map(|()| Value::Null),
                    "hasFor" => Ok(Value::Bool(current.has_for(args[0].as_str().unwrap()))),
                    "authorizes" => Ok(Value::Bool(current.authorizes(args[0].as_str().unwrap(), &arg(1)))),
                    "session" => {
                        let options = arg(2);
                        let options = SessionOptions {
                            skills_only: options.yes("skillsOnly"),
                            live_oauth: options.yes("liveOAuth"),
                            collect_prompts: options.yes("collectPrompts"),
                        };
                        current.session(args[0].as_str().unwrap(), args[1].as_str().unwrap(), options).map(|session| session_value(&session))
                    }
                    "stops" => {
                        let chat = args[0].as_str().unwrap();
                        let stops = current.stops_for(chat);
                        let before = {
                            let held = stops.lock().unwrap();
                            json!({ "plugins": held.plugins.len(), "total": held.total })
                        };
                        {
                            let mut held = stops.lock().unwrap();
                            held.plugins.insert("x".into(), bk_plugins::runtime::PluginStop { blocks: 1, told: false });
                            held.total = 4;
                            held.told_total = true;
                        }
                        current.turn_started(chat);
                        let held = stops.lock().unwrap();
                        Ok(
                            json!({ "before": before, "after": { "plugins": held.plugins.len(), "total": held.total, "toldTotal": held.told_total }, "same": Arc::ptr_eq(&current.stops_for(chat), &stops) }),
                        )
                    }
                    "snapshots" => Ok(snapshots(&dir)),
                    "forgetBot" => {
                        current.forget_bot(args[0].as_str().unwrap());
                        Ok(Value::Null)
                    }
                    "tokenIds" => Ok(Value::Array(
                        current
                            .oauth_tools()
                            .iter()
                            .map(|tool| {
                                let mut shown = Map::new();
                                for key in ["id", "name", "manifestName", "url", "clientId", "vaultOwner"] {
                                    if let Some(found) = tool.get(key) {
                                        shown.insert(key.into(), found.clone());
                                    }
                                }
                                Value::Object(shown)
                            })
                            .collect(),
                    )),
                    "intact" => {
                        let row = current.records().into_iter().find(|row| row.at("preview").text("id") == args[0].as_str()).unwrap();
                        Ok(Value::Bool(current.intact(&row)))
                    }
                    "authServer" => Ok(current.auth_server(args[0].as_str().unwrap()).unwrap_or(Value::Null)),
                    "cancelSignIn" => {
                        current.cancel_sign_in(args[0].as_str().unwrap());
                        Ok(Value::from(1))
                    }
                    "answerSignIn" => {
                        current.answer_sign_in(args[0].as_str().unwrap(), args[1].as_str().unwrap());
                        Ok(Value::Null)
                    }
                    "signIn" => current.sign_in(args[0].as_str().unwrap(), &SignInOptions::default()).await,
                    "signOut" => current.sign_out(args[0].as_str().unwrap()).await.map(|()| Value::Null),
                    "signInById" => {
                        let id = server(args[0].as_u64().unwrap() as usize).map_or("none".to_owned(), |tool| tool.text("id").unwrap().to_owned());
                        let mut options = SignInOptions::default();
                        if let Some(values) = arg(1).as_object() {
                            options.values = values.clone();
                        }
                        current.sign_in(&id, &options).await
                    }
                    "signOutById" => {
                        let id = server(args[0].as_u64().unwrap() as usize).map_or("none".to_owned(), |tool| tool.text("id").unwrap().to_owned());
                        current.sign_out(&id).await.map(|()| Value::Null)
                    }
                    "tokenById" => {
                        let (bot, how) = (args[0].as_str().unwrap(), arg(2));
                        let tool = server(args[1].as_u64().unwrap() as usize);
                        let mut request = Map::new();
                        request.insert("server".into(), tool.as_ref().map_or(Value::from("none"), |tool| tool.at("name").clone()));
                        if let Some(url) = tool.as_ref().and_then(|tool| tool.get("url")) {
                            request.insert("url".into(), url.clone());
                        }
                        match how.flag("withId") {
                            Some(true) => {
                                request.insert("serverId".into(), tool.as_ref().unwrap().at("id").clone());
                            }
                            Some(false) => {
                                request.insert("serverId".into(), Value::from("wrong-id"));
                            }
                            None => {}
                        }
                        for key in ["reason", "rejectedAccessToken"] {
                            if how.truthy(key) {
                                request.insert(key.into(), how.at(key).clone());
                            }
                        }
                        current.token(bot, &Value::Object(request)).await
                    }
                    "savedById" => {
                        let tool = server(args[1].as_u64().unwrap() as usize);
                        let mut request = Map::new();
                        request.insert("server".into(), tool.as_ref().map_or(Value::from("none"), |tool| tool.at("name").clone()));
                        if let Some(url) = tool.as_ref().and_then(|tool| tool.get("url")) {
                            request.insert("url".into(), url.clone());
                        }
                        Ok(json!(current.saved_tokens(args[0].as_str().unwrap(), &Value::Object(request))))
                    }
                    other => panic!("no method {other}"),
                };
                out = Some(match result {
                    Ok(Value::Null) => json!({}),
                    other => outcome(other),
                });
            }
            other => panic!("no op {other}"),
        }
        if let Some(out) = out {
            record["out"] = placed(&out);
        }
        if let Some(list) = snapshot_list {
            record["snapshots"] = list;
        }
        record["events"] = placed(&json!(host.take_events()));
        let now = match std::fs::read_to_string(dir.join("plugins.json")) {
            Ok(text) => placed(&serde_json::from_str(&text).unwrap()),
            Err(_) => Value::Null,
        };
        record["state"] = if now == last_state { Value::from("same") } else { shrink(now.clone()) };
        last_state = now;
        // The answer is compared as Node made it: an answer that is nothing is `{}`, and fields the op has are the same.
        let mut expected = op.clone();
        let mut actual = record;
        for key in [
            "op",
            "method",
            "args",
            "verify",
            "at",
            "bots",
            "locked",
            "files",
            "id",
            "file",
            "text",
            "remove",
            "rows",
            "links",
            "signed",
            "vaultBroken",
            "signInFails",
        ] {
            if let Some(map) = expected.as_object_mut() {
                map.shift_remove(key);
            }
            if let Some(map) = actual.as_object_mut() {
                map.shift_remove(key);
            }
        }
        let describe = format!("op {index} {kind} {}", op.text("method").unwrap_or_default());
        same(&describe, &actual, &expected);
    }
}
