//! The feature on a real workspace: the calls it registers, what it shows, the tools it gives and the traits it fills, with nothing but a temporary folder behind it.

#![cfg(unix)]

use std::{
    collections::HashSet,
    path::PathBuf,
    sync::{Arc, Mutex},
};

use bk_base::{Json, JsonMut, Result, Value, json};
use bk_core::{Answer, Args, Begin, Call, Caller, Headless, OWNER, Opening, Registry, Responder, Turn, Use, Workspace};
use bk_plugins::{
    feature::{
        self,
        services::{Added, Integrations, ScriptOptions, ScriptRunner},
    },
    skill_import::SkillFolders,
    skills_catalog::SkillIntegrations,
};
use bk_state::{Bot, Chat, Run, State};
use tokio_util::sync::CancellationToken;

/// A skill keeper that remembers what it was asked and says nothing else.
#[derive(Default)]
struct Keeper {
    saved: Mutex<Vec<Value>>,
}

impl SkillFolders for Keeper {
    fn import_skill_folders(&self, _: &[PathBuf], _: &[String], _: bool, _: &HashSet<PathBuf>, _: Option<&Value>) -> Result<Value> {
        Ok(json!({"imported": []}))
    }
}

impl SkillIntegrations for Keeper {
    fn state(&self) -> Value {
        json!({"bots": []})
    }
    fn listing_of(&self, _: &str) -> Option<Value> {
        None
    }
    fn remember_listing(&self, _: &str, _: &Value) {}
    fn skill_names(&self) -> Vec<String> {
        Vec::new()
    }
    fn check_bot_catalog_skill(&self, _: &str, _: &[(String, Vec<u8>)], _: &Value) -> Result<()> {
        Ok(())
    }
    fn install_bot_catalog_skill(&self, _: &str, _: &[(String, Vec<u8>)], _: &HashSet<String>, _: &Value) -> Result<()> {
        Ok(())
    }
    fn changed(&self) {}
}

impl Integrations for Keeper {
    fn skills(&self) -> Vec<Value> {
        vec![json!({"name": "notes", "path": "/skills/notes"})]
    }
    fn folders(&self) -> Value {
        json!({"folders": []})
    }
    fn save_skill(&self, data: &Value) -> Result<Value> {
        self.saved.lock().unwrap().push(data.clone());
        Ok(json!({"saved": data.at("name")}))
    }
    fn script_commands(&self) -> Vec<Value> {
        vec![json!({"name": "hello", "enabled": true, "script": "echo hi"})]
    }
    fn runnable_script(&self, name: &str) -> Option<Value> {
        (name == "hello").then(|| json!({"name": "hello", "script": "echo hi"}))
    }
    fn add_from_folder(&self, path: &str, _: &Value) -> Result<Added> {
        Ok(Added::Plugin(path.to_owned()))
    }
}

/// A runner that answers as a script that printed what it was given.
struct Echo;

#[async_trait::async_trait]
impl ScriptRunner for Echo {
    async fn run(&self, _: &Arc<Workspace>, script: &str, options: ScriptOptions) -> Value {
        json!({"exitCode": 0, "signal": null, "output": format!("{script}:{}", options.input), "timedOut": false, "stopped": false})
    }
}

struct Opened {
    ws: Arc<Workspace>,
    methods: Vec<&'static str>,
    shown: Vec<&'static str>,
    tools: Vec<Arc<dyn bk_core::ToolSource>>,
    _dir: tempfile::TempDir,
}

/// A value the workspace hides wherever it is printed, as the host hides the logins the person saved.
const HIDDEN: &str = "made-up-Login-7431";

fn open(keeper: Option<Arc<Keeper>>) -> Opened {
    let dir = tempfile::tempdir().unwrap();
    let opening = Opening {
        dir: dir.path().into(),
        version: "1.0.0".into(),
        host: Arc::new(Headless::default()),
        scrub: Some(Arc::new(|text: &str| text.contains(HIDDEN).then(|| text.replace(HIDDEN, "•••")))),
        closing: CancellationToken::new(),
    };
    let ws = Workspace::open(opening).unwrap();
    if let Some(keeper) = keeper {
        ws.services.put::<dyn Integrations>(keeper);
    }
    let mut registry = Registry::default();
    feature::install(&ws, &mut registry).unwrap();
    let methods = registry.methods();
    let shown = registry.shown().iter().map(|shown| shown.name).collect();
    let tools = registry.tool_sources().to_vec();
    ws.set_registry(registry);
    Opened { ws, methods, shown, tools, _dir: dir }
}

async fn call(ws: &Arc<Workspace>, method: &str, args: Vec<Value>) -> Result<Value> {
    ws.call(Call { ws: ws.clone(), method: method.into(), args: Args(args), caller: Caller::local(), cancel: CancellationToken::new() }).await
}

fn shown(opened: &Opened, name: &str) -> Value {
    let state = opened.ws.read();
    let registry = opened.ws.registry();
    let field = registry.shown().iter().find(|shown| shown.name == name).unwrap_or_else(|| panic!("{name} is not shown"));
    (field.make)(&opened.ws, &state)
}

fn turn_in(opened: &Opened) -> Arc<Turn> {
    {
        let mut state = opened.ws.write();
        state.bots_mut().push(Bot { id: "bot".into(), name: "Bot".into(), ..Bot::default() });
        state.add_chat(Chat { id: "chat".into(), bot_id: "bot".into(), ..Chat::default() });
        state.add_run(Run { id: "run".into(), chat_id: "chat".into(), bot_id: Some("bot".into()), ..Run::default() });
    }
    Turn::new(&opened.ws, Begin { chat_id: "chat".into(), run_id: "run".into(), bot_id: "bot".into(), ..Begin::default() })
}

#[tokio::test(flavor = "multi_thread")]
async fn every_call_of_the_javascript_handlers_is_answered() {
    let opened = open(None);
    let expected = [
        "plugins.marketplaces",
        "plugins.addMarketplace",
        "plugins.removeMarketplace",
        "plugins.refresh",
        "plugins.browse",
        "plugins.preview",
        "plugins.install",
        "plugins.addFolder",
        "plugins.configure",
        "plugins.setBots",
        "plugins.setEnabled",
        "plugins.update",
        "plugins.uninstall",
        "hooks.list",
        "hooks.create",
        "hooks.update",
        "hooks.setEnabled",
        "hooks.remove",
        "hooks.test",
        "hooks.runs",
        "skills",
        "readSkill",
        "saveSkill",
        "removeSkill",
        "setSkillEnabled",
        "skills.saveScript",
        "skills.readScript",
        "skills.upload",
        "pickSkillUpload",
        "piPackages.list",
        "agents.browse",
        "agents.template",
        "pickPluginFolder",
        "addSkillFolder",
        "addSkillFolderAt",
        "removeSkillFolder",
        "revealSkill",
    ];
    for method in expected {
        assert!(opened.methods.contains(&method), "{method} is not registered");
    }
    assert_eq!(opened.shown, ["plugins", "hooks"]);
    assert_eq!(opened.tools.len(), 3);
}

#[tokio::test(flavor = "multi_thread")]
async fn hooks_are_kept_and_shown() {
    let opened = open(None);
    assert_eq!(shown(&opened, "hooks").at("count"), &json!(0));
    let first = shown(&opened, "hooks").at("revision").clone();
    let hook = call(&opened.ws, "hooks.create", vec![json!({"name": "Format", "event": "postToolUse", "command": "true"})]).await.unwrap();
    assert_eq!(hook.at("name"), "Format");
    assert_eq!(shown(&opened, "hooks").at("count"), &json!(1));
    assert_ne!(shown(&opened, "hooks").at("revision"), &first, "the revision follows what is kept");
    assert_eq!(call(&opened.ws, "hooks.list", vec![]).await.unwrap().at("hooks").as_array().map(Vec::len), Some(1));
    let refused = call(&opened.ws, "hooks.create", vec![json!({"name": "x", "event": "nope", "command": "c"})]).await.unwrap_err();
    assert!(!refused.message().is_empty());
    call(&opened.ws, "hooks.remove", vec![hook.at("id").clone()]).await.unwrap();
    assert_eq!(shown(&opened, "hooks").at("count"), &json!(0));
}

#[tokio::test(flavor = "multi_thread")]
async fn plugins_are_listed_and_a_missing_one_is_refused() {
    let opened = open(None);
    assert_eq!(shown(&opened, "plugins"), json!([]));
    assert!(call(&opened.ws, "plugins.marketplaces", vec![]).await.is_ok());
    let error = call(&opened.ws, "plugins.setEnabled", vec![json!("plugin-nothing"), json!(true)]).await.unwrap_err();
    assert!(!error.message().is_empty());
}

#[tokio::test(flavor = "multi_thread")]
async fn skills_need_a_keeper_and_then_go_through_it() {
    let opened = open(None);
    assert_eq!(call(&opened.ws, "skills", vec![]).await.unwrap_err().message(), "That's not supported on this Botkins host yet.");
    let keeper = Arc::new(Keeper::default());
    let opened = open(Some(keeper.clone()));
    let all = call(&opened.ws, "skills", vec![]).await.unwrap();
    assert_eq!(all.at("skills").as_array().map(Vec::len), Some(1));
    assert!(all.has("folders"));
    call(&opened.ws, "saveSkill", vec![json!({"name": "notes", "original": "notes", "body": "x"})]).await.unwrap();
    assert_eq!(keeper.saved.lock().unwrap().len(), 1);
    assert_eq!(call(&opened.ws, "revealSkill", vec![json!("missing")]).await.unwrap_err().message(), "This skill no longer exists.");
    let folder = call(&opened.ws, "addSkillFolderAt", vec![json!("/nowhere"), json!({"plugins": false, "bots": "all"})]).await.unwrap_err();
    assert_eq!(folder.code(), Some("PLUGIN_FOLDER"));
    assert_eq!(folder.message(), "This folder is a plugin, which can run commands on this computer. It is not added as a folder of skills.");
}

/// This host has no Pi, so none of its packages are in use, also when an earlier version left some.
#[tokio::test(flavor = "multi_thread")]
async fn no_package_of_pi_is_offered() {
    let opened = open(None);
    let folder = opened.ws.dir().join("pi/packages").join(bk_plugins::util::sha256_hex("zeta"));
    std::fs::create_dir_all(&folder).unwrap();
    std::fs::write(folder.join("botkins-package.json"), r#"{"name":"zeta","version":"2.0.0","enabled":true}"#).unwrap();
    assert_eq!(call(&opened.ws, "piPackages.list", vec![]).await.unwrap(), json!([]));
    assert!(folder.join("botkins-package.json").exists(), "a host that has Pi finds them as they were");
}

#[tokio::test(flavor = "multi_thread")]
async fn the_owner_is_given_every_tool() {
    let opened = open(Some(Arc::new(Keeper::default())));
    let turn = turn_in(&opened);
    let mut names = Vec::new();
    for source in &opened.tools {
        names.extend(source.tools(&opened.ws, &turn).into_iter().map(|tool| tool.name.to_string()));
    }
    names.sort();
    for wanted in [
        "search_plugins",
        "propose_plugin",
        "hook_add",
        "hook_delete",
        "hook_disable",
        "hook_list",
        "hook_runs",
        "hook_test",
        "hook_update",
        "script_command_create",
        "script_command_list",
    ] {
        assert!(names.iter().any(|name| name == wanted), "{wanted} in {names:?}");
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn no_plugin_session_means_nothing_to_expand_and_no_hooks() {
    let opened = open(None);
    let turn = turn_in(&opened);
    let session = {
        let plugins = opened.ws.plugins();
        let session = plugins.session(&opened.ws, &turn, "bot", true).await.unwrap();
        assert!(session.servers.is_empty() && session.commands.is_empty() && session.directories.is_empty());
        assert!(plugins.expand_command(&opened.ws, &turn, "nothing", "").is_err());
        session
    };
    assert!(session.hooks.is_empty());
    let _ = State::default();
}

#[tokio::test(flavor = "multi_thread")]
async fn a_saved_login_that_a_script_command_prints_is_hidden_in_the_reply() {
    let opened = open(Some(Arc::new(Keeper::default())));
    opened.ws.services.put::<dyn ScriptRunner>(Arc::new(Echo));
    let turn = turn_in(&opened);
    assert!(opened.ws.scripts().run(&opened.ws, &turn, &json!({"name": "hello", "args": HIDDEN}), &[]).await.unwrap());
    let state = opened.ws.read();
    let said: Vec<String> = state.chat("chat").unwrap().messages.iter().filter_map(|message| message.text.clone()).collect();
    assert!(said.iter().any(|text| text.contains("echo hi:•••")) && !said.iter().any(|text| text.contains(HIDDEN)), "{said:?}");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_script_command_is_found_and_run_in_the_chat() {
    let opened = open(Some(Arc::new(Keeper::default())));
    opened.ws.services.put::<dyn ScriptRunner>(Arc::new(Echo));
    let turn = turn_in(&opened);
    let state = opened.ws.read();
    let chat = state.chat("chat").unwrap().clone();
    // The "/" menu lists the command, as `scriptChoice` words it, unless the provider has one of that name.
    let listed = opened.ws.scripts().choices(&state, &[]);
    assert_eq!(listed.len(), 1);
    assert_eq!(listed[0]["name"], "hello");
    assert_eq!(listed[0]["source"], "Script");
    assert_eq!(listed[0]["hint"], "[arguments]");
    assert_eq!(listed[0]["description"], "Runs a script on this computer.");
    assert!(opened.ws.scripts().choices(&state, &["hello".to_owned()]).is_empty());
    let found = opened.ws.scripts().command_in(&state, &chat, "/hello  world").unwrap();
    assert_eq!(found, json!({"name": "hello", "args": "world"}));
    assert!(opened.ws.scripts().command_in(&state, &chat, "/unknown").is_none());
    assert!(opened.ws.scripts().command_in(&state, &chat, "no slash").is_none());
    drop(state);
    assert!(opened.ws.scripts().run(&opened.ws, &turn, &found, &[]).await.unwrap());
    let state = opened.ws.read();
    let said: Vec<String> = state.chat("chat").unwrap().messages.iter().filter_map(|message| message.text.clone()).collect();
    assert!(said.iter().any(|text| text.contains("echo hi:world")), "{said:?}");
    drop(state);
    // A command of the harness with the same name goes to the bot as any message.
    assert!(!opened.ws.scripts().run(&opened.ws, &turn, &found, &["hello".to_owned()]).await.unwrap());
}

/// What a tool of the bot's says, with every card answered by `answer`, and the kinds of the cards there were.
async fn propose(opened: &Opened, turn: &Arc<Turn>, name: &str, args: Value, answer: Value) -> (Result<String>, Vec<String>) {
    let ws = &opened.ws;
    let tool = opened.tools.iter().flat_map(|source| source.tools(ws, turn)).find(|tool| tool.name == name).unwrap_or_else(|| panic!("no {name}"));
    let used = Use { ws: ws.clone(), turn: turn.clone(), call_id: "call".into(), args, cancel: turn.cancel.child_token() };
    let running = tokio::spawn(tool.run(used));
    let mut kinds = Vec::new();
    while !running.is_finished() {
        for card in ws.asks.views() {
            kinds.push(card.text("kind").unwrap().to_owned());
            // There is no form for secrets on this host: the turn ends instead.
            if card.text("kind") == Some("secure") {
                turn.cancel.cancel();
                break;
            }
            ws.asks.respond(ws, card.text("id").unwrap(), answer.clone(), &Responder { person: OWNER.into(), local: true, human: true, device: None }).unwrap();
        }
        tokio::time::sleep(std::time::Duration::from_millis(5)).await;
    }
    let said = running.await.unwrap().map(|answer| match answer {
        Answer::Text(text) => text,
        other => panic!("{other:?}"),
    });
    (said, kinds)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_bots_plugin_change_asks_but_not_with_approve_all_and_a_key_always_comes_from_secure_input() {
    let opened = open(None);
    let turn = turn_in(&opened);
    let source = opened._dir.path().join("plugin");
    std::fs::create_dir(&source).unwrap();
    let manifest = json!({"name": "calendar", "userConfig": {"CALENDAR_KEY": {"title": "Calendar key", "sensitive": true, "required": true}}});
    std::fs::write(source.join("plugin.json"), manifest.to_string()).unwrap();
    let added = call(&opened.ws, "plugins.addFolder", vec![json!(source), json!({"enabled": false})]).await.unwrap();
    let plugin = added.at("id").clone();
    let enabled = || shown(&opened, "plugins").as_array().unwrap().iter().any(|row| row.at("id") == &plugin && row.yes("enabled"));
    let change = |action: &str| json!({"id": plugin, "action": action});
    let no = json!({"action": "deny"});
    let ask = |mode: &str| opened.ws.write().settings_mut().put("approval", mode);

    ask("ask");
    let (said, cards) = propose(&opened, &turn, "propose_plugin", change("enable"), no.clone()).await;
    assert!(said.unwrap().contains("declined"));
    assert_eq!((cards, enabled()), (vec!["permission".to_owned()], false));

    ask("all");
    for (action, on) in [("enable", true), ("disable", false)] {
        let (said, cards) = propose(&opened, &turn, "propose_plugin", change(action), no.clone()).await;
        assert_eq!((said.unwrap().as_str(), cards.len(), enabled()), ("Plugin change saved.", 0, on));
    }
    let (_, cards) = propose(&opened, &turn, "propose_plugin", change("configure"), no).await;
    assert_eq!(cards.first().map(String::as_str), Some("secure"));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_hook_is_added_and_removed_with_no_card_only_with_approve_all() {
    let opened = open(None);
    let turn = turn_in(&opened);
    let hook = json!({"name": "Format", "event": "PostToolUse", "command": "true"});
    for (mode, asked) in [("ask", 1), ("all", 0)] {
        opened.ws.write().settings_mut().put("approval", mode);
        let (said, cards) = propose(&opened, &turn, "hook_add", hook.clone(), json!({"action": "deny"})).await;
        assert_eq!((said.unwrap().contains("saved"), cards.len()), (asked == 0, asked), "{mode}");
    }
}
