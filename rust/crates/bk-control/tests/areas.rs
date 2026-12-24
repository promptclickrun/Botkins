//! The calls of the areas that find a thing by its name and then make one of the workspace's calls: tools, skills,
//! plugins, preferences, routines, and the app's own socket. Each test is a refusal or a line that the JavaScript host
//! has too, checked over a real socket.
//!
//! They talk over the control socket, which Windows has none of.

#![cfg(unix)]

mod common;

use std::sync::Arc;

use bk_base::{Result, Value, json};
use bk_control::{Basic, Schedules, SignIns, ToolOwner};
use bk_core::{BoxFuture, Registry, Workspace};
use bk_state::Bot;
use common::Harness;
use parking_lot::Mutex;

type Seen = Arc<Mutex<Vec<(String, Vec<Value>)>>>;

fn recording(seen: &Seen, names: &[&'static str], registry: &mut Registry) {
    for name in names {
        let seen = seen.clone();
        registry.answer(name, move |call| {
            seen.lock().push((call.method.to_string(), call.args.0.clone()));
            Ok(Value::Null)
        });
    }
}

fn shows(registry: &mut Registry, name: &'static str, from: &'static [&'static str], value: Value) {
    registry.show(name, from, move |_, _| value.clone());
}

#[tokio::test]
async fn a_tool_that_is_a_program_needs_the_persons_yes_and_no_secret_comes_back() {
    let seen = Seen::default();
    let host = Harness::with(
        |registry| {
            recording(&seen, &["removeMcpServer"], registry);
            registry.answer("saveMcpServer", |_| Ok(json!("mcp_1")));
            shows(
                registry,
                "mcpServers",
                &["mcpServers"],
                json!([{"id": "mcp_1", "name": "Files", "type": "stdio", "command": "npx", "args": ["files"], "env": ["TOKEN"], "enabled": true}]),
            );
        },
        |terminal| terminal,
    )
    .await;
    let data = json!({"name": "Files", "command": "npx", "args": ["files"], "env": {"TOKEN": "s3cr3t-value"}});
    let refused = host.call("tools.add", vec![data.clone()]).await.unwrap_err();
    assert_eq!(refused.code(), Some("NEEDS_YES"));
    assert_eq!(
        refused.message(),
        "A tool with a command starts a program on this computer, as the user that runs Botkins. Show the person the line that will run, and give `agreed: true` (on the command line, `--yes`)."
    );
    let added = host.call("tools.add", vec![data, json!({"agreed": true})]).await.unwrap();
    assert_eq!(added["kind"], json!("command"));
    assert_eq!(added["runs"], json!(["npx", "files"]));
    assert_eq!(added["env"], json!(["TOKEN"]));
    assert!(!added.to_string().contains("s3cr3t-value"));
    assert!(!host.said().contains("s3cr3t-value"), "{}", host.said());

    let error = host.call("tools.remove", vec![json!("Files")]).await.unwrap_err();
    assert_eq!(
        error.message(),
        "Removing the tool Files, which deletes its stored values and its sign-in, needs a yes, because it cannot be got back. Show that to the person, and give `{ \"agreed\": true }` as the last argument (on the command line, `botkins tools remove --yes`)."
    );
    assert!(seen.lock().is_empty());
    host.call("tools.remove", vec![json!("files"), json!({"agreed": true})]).await.unwrap();
    assert_eq!(seen.lock()[0].1, vec![json!("mcp_1")]);
    let missing = host.call("tools.get", vec![json!("nothing")]).await.unwrap_err();
    assert_eq!((missing.code(), missing.message()), (Some("NOT_FOUND"), "There is no tool called nothing. See `botkins tools list`."));
    host.close().await;
}

struct Signing(Arc<Mutex<Vec<String>>>);

impl SignIns for Signing {
    fn start_tool(&self, owner: ToolOwner, id: &str, name: &str, hold: bool, done: Arc<dyn Fn(bool) + Send + Sync>) -> BoxFuture<Result<Value>> {
        self.0.lock().push(format!("{owner:?} {id} {name} {hold}"));
        done(false);
        Box::pin(async { Ok(json!({"session": "s1", "minutes": 10})) })
    }
}

#[tokio::test]
async fn a_sign_in_that_is_done_leaves_one_line_with_the_tool_and_nothing_of_the_page() {
    let started = Arc::new(Mutex::new(Vec::new()));
    let host = {
        let started = started.clone();
        Harness::with(
            |registry| {
                shows(registry, "mcpServers", &["mcpServers"], json!([{"id": "mcp_2", "name": "Docs", "type": "http", "url": "https://docs.example.test/mcp"}]))
            },
            move |terminal| terminal.with_signins(Arc::new(Signing(started))),
        )
        .await
    };
    let answer = host.call("tools.signIn", vec![json!("Docs"), json!({"hold": true})]).await.unwrap();
    assert_eq!(answer, json!({"session": "s1", "minutes": 10, "id": "mcp_2", "name": "Docs"}));
    assert_eq!(started.lock()[0], "Tools mcp_2 Docs true");
    assert!(host.said().contains("Changed from the command line: tools.signIn Docs (signed in)"), "{}", host.said());
    host.close().await;
}

#[tokio::test]
async fn a_plugin_that_runs_commands_is_switched_on_only_with_the_revision_that_was_looked_at() {
    let seen = Seen::default();
    let revision = "a".repeat(64);
    let host = Harness::with(
        |registry| {
            recording(&seen, &["plugins.setEnabled", "plugins.install"], registry);
            shows(
                registry,
                "plugins",
                &["plugins"],
                json!([{"id": "p1", "name": "Lint", "enabled": false, "bots": "all", "revision": "a".repeat(64), "contents": {"hooks": [{"event": "PreToolUse", "command": "lint"}]}}]),
            );
        },
        |terminal| terminal,
    )
    .await;
    let error = host.call("plugins.setEnabled", vec![json!("Lint"), json!(true)]).await.unwrap_err();
    assert_eq!(error.message(), "This plugin runs commands on this computer. Give the revision that was looked at (`botkins plugins show` prints it).");
    let other = host.call("plugins.setEnabled", vec![json!("p1"), json!(true), json!("b".repeat(64))]).await.unwrap_err();
    assert!(other.message().starts_with("This plugin is not the one that was looked at"), "{}", other.message());
    assert!(seen.lock().is_empty());
    let shown = host.call("plugins.setEnabled", vec![json!("p1"), json!(true), json!({"revision": revision})]).await.unwrap();
    assert_eq!(seen.lock()[0].1, vec![json!("p1"), json!(true), json!({"revision": "a".repeat(64)})]);
    assert_eq!(shown["runs"][0]["what"], json!("hook"));
    assert_eq!(shown["botNames"], json!("all"));

    let install = host.call("plugins.install", vec![json!("market/lint"), json!({})]).await.unwrap_err();
    assert_eq!(install.code(), Some("BAD_ARGUMENT"));
    assert!(install.message().starts_with("Give the revision of the plugin that was looked at"), "{}", install.message());
    let reference = host
        .call("plugins.install", vec![json!("market/lint"), json!({"revision": "a".repeat(64), "values": {"key": {"$credential": "c1"}}})])
        .await
        .unwrap_err();
    assert_eq!(
        reference.message(),
        "A saved credential is chosen in the app's window or on a paired phone. From the command line, give the value itself (`--settings`, or the hidden question)."
    );
    host.close().await;
}

#[tokio::test]
async fn a_private_recipe_is_previewed_and_removed_on_the_owners_own_device() {
    let seen = Seen::default();
    let host = Harness::with(
        |registry| recording(&seen, &["market.recipePreview", "market.recipeUninstall", "market.browse", "plugins.browse"], registry),
        |terminal| terminal,
    )
    .await;
    let error = host.call("market.recipePreview", vec![json!("local/mine")]).await.unwrap_err();
    assert_eq!(error.message(), "Preview a private recipe on the owner's phone or computer.");
    let error = host.call("market.recipeUninstall", vec![json!("local/mine")]).await.unwrap_err();
    assert_eq!(error.message(), "Remove a private recipe on the owner's phone or computer.");
    host.call("market.recipePreview", vec![json!("signed/one")]).await.unwrap();
    // The plugin family goes through by the app's own names; the rest of the workspace's calls do not.
    host.call("plugins.browse", vec![json!({"query": "x"})]).await.unwrap();
    assert!(host.call("market.browse", vec![]).await.is_ok());
    assert_eq!(seen.lock().len(), 3);
    assert!(host.call("market.hookInstall", vec![]).await.is_err());
    host.close().await;
}

#[tokio::test]
async fn a_preference_is_one_of_the_list_and_a_looser_one_needs_the_persons_yes() {
    let seen = Seen::default();
    let host = Harness::with(|registry| recording(&seen, &["setPreferences"], registry), |terminal| terminal).await;
    let unknown = host.call("preferences.get", vec![json!("nope")]).await.unwrap_err();
    assert_eq!(unknown.code(), Some("NOT_FOUND"));
    assert!(
        unknown.message().starts_with("There is no preference called nope. The keys are: appearance.theme, appearance.colorTheme,"),
        "{}",
        unknown.message()
    );
    let odd = host.call("preferences.get", vec![json!("a b")]).await.unwrap_err();
    assert!(odd.message().starts_with("There is no preference called that. The keys are:"), "{}", odd.message());

    let clock = host.call("preferences.set", vec![json!("notifications.quietHours.from"), json!("25:00")]).await.unwrap_err();
    assert_eq!(clock.message(), "notifications.quietHours.from takes a time of day as HH:MM, such as 22:30.");
    let flag = host.call("preferences.set", vec![json!("teamwork"), json!("maybe")]).await.unwrap_err();
    assert_eq!(flag.message(), "teamwork takes on or off.");
    let wider = host.call("preferences.set", vec![json!("teamwork"), json!("on")]).await.unwrap_err();
    assert_eq!(wider.code(), Some("NEEDS_YES"));
    assert_eq!(
        wider.message(),
        "Turning teamwork on lets a bot bring other bots into a chat to work for it: bots get more room. Show that to the person, and give `{ \"agreed\": true }` after the value (on the command line, `--yes`)."
    );
    assert!(seen.lock().is_empty());
    host.call("preferences.set", vec![json!("teamwork"), json!("on"), json!({"agreed": true})]).await.unwrap();
    host.call("preferences.set", vec![json!("appearance.theme"), json!(" DARK ")]).await.unwrap();
    host.call("preferences.set", vec![json!("notifications.quietHours.from"), json!("22:30")]).await.unwrap();
    let place = host.call("preferences.set", vec![json!("dock.place"), json!("bottom")]).await.unwrap_err();
    assert_eq!(place.message(), "dock.place takes one of top, left, right, bottom-left, bottom-right.");
    host.call("preferences.set", vec![json!("dock.place"), json!("bottom-left")]).await.unwrap();
    let patches: Vec<Value> = seen.lock().iter().map(|(_, args)| args[0].clone()).collect();
    assert_eq!(
        patches,
        vec![
            json!({"teamwork": true}),
            json!({"appearance": {"theme": "dark"}}),
            json!({"notifications": {"quietHours": {"from": "22:30"}}}),
            json!({"dock": {"place": "bottom-left"}}),
        ]
    );
    let tool = host.call("macTools.set", vec![json!("nothing"), json!("read")]).await.unwrap_err();
    assert_eq!(tool.message(), "There is no Mac tool called nothing. They are: imessage, mail.");
    host.close().await;
}

/// The rules of a schedule, as far as the calls here need them: every cron line is "* * * * *" and runs every minute.
struct EveryMinute;

impl Schedules for EveryMinute {
    fn view(&self, _: &Arc<Workspace>, chat: &str, entry: &Value) -> Result<Value> {
        Ok(json!({"id": chat, "name": entry["name"], "enabled": true}))
    }
    fn fields(&self, input: &Value, now: i64) -> Result<Value> {
        Ok(
            json!({"name": input["name"], "prompt": input["prompt"], "cadence": {"kind": "custom", "cron": "* * * * *"}, "recurring": true, "cron": "* * * * *", "nextAt": now + 60_000, "timezone": "UTC"}),
        )
    }
    fn next_time(&self, _: &str, _: &Value, after: i64) -> Result<i64> {
        Ok(after + 60_000)
    }
    fn slow_enough(&self, _: &str, _: i64, _: &Value) -> bool {
        false
    }
    fn describe(&self, cadence: &Value) -> Result<String> {
        Ok(format!("Described {}", cadence["kind"].as_str().unwrap_or("nothing")))
    }
    fn compile(&self, cadence: &Value, _: &Value, _: i64) -> Result<Value> {
        Ok(json!({"cadence": cadence, "recurring": true, "cron": "* * * * *"}))
    }
    fn delivery(&self, _: &Arc<Workspace>, _: &Value, _: &str, _: &str) -> Result<Value> {
        Ok(Value::Null)
    }
    fn notify(&self, _: &Value) -> Result<Option<bool>> {
        Ok(None)
    }
    fn delete_after_run(&self, _: &Value, _: &Value) -> Result<Option<bool>> {
        Ok(None)
    }
    fn notify_channels(&self, _: &Arc<Workspace>, given: &Value, _: &Value) -> Result<Value> {
        Ok(given.clone())
    }
    fn describe_channels(&self, _: &Arc<Workspace>, _: &Value) -> Value {
        json!([])
    }
    fn same_channels(&self, a: &Value, b: &Value) -> bool {
        a == b
    }
    fn run_detail(&self, _: &Arc<Workspace>, _: &str, _: &str) -> Option<Value> {
        None
    }
    fn run(&self, _: &Arc<Workspace>, _: &str) -> BoxFuture<Result<()>> {
        Box::pin(async { Ok(()) })
    }
    fn set_enabled(&self, _: &Arc<Workspace>, _: &str, _: bool) -> Result<()> {
        Ok(())
    }
}

fn with_a_bot(host: &Harness) {
    host.ws.write().bots_mut().push(Bot { id: "bot_1".into(), name: "Ada".into(), ..Bot::default() });
}

#[tokio::test]
async fn a_routine_that_runs_every_minute_needs_the_agreement_of_the_person() {
    let seen = Seen::default();
    let host = Harness::with(
        |registry| {
            registry.answer("createRoutine", |_| Ok(json!("chat_9")));
            recording(&seen, &["previewCadence"], registry);
        },
        |terminal| terminal.with_schedules(Arc::new(EveryMinute)),
    )
    .await;
    with_a_bot(&host);
    let data = json!({"bot": "ada", "name": "Pulse", "prompt": "Check the weather", "cadence": {"kind": "custom", "cron": "* * * * *"}});
    let review = host.call("routines.review", vec![Value::Null, data.clone()]).await.unwrap();
    assert_eq!(review["fastMinutes"], json!(1));
    assert_eq!(review["bot"], json!("Ada"));
    assert_eq!(review["meaning"], json!("Cron fields: minute *, hour *, day of the month *, month *, day of the week * (* is every one)"));
    assert_eq!(review["next"].as_array().map(Vec::len), Some(2));
    let error = host.call("routines.add", vec![data.clone()]).await.unwrap_err();
    assert_eq!(error.code(), Some("NEEDS_AGREEMENT"));
    assert_eq!(
        error.message(),
        "This schedule runs as often as every minute. Each run uses one model turn, and a model turn can cost money. Show it to the person and ask first. `botkins routines` does that and needs --yes. A call to the socket carries { fastSchedule: true } as its last argument once the person agreed."
    );
    // The call was refused before the app was asked to make anything; a change that fails leaves its line, as in the JavaScript host.
    assert!(host.said().contains("Tried from the command line: routines.add Pulse (it failed)"), "{}", host.said());
    assert!(!host.said().contains("Changed from the command line"), "{}", host.said());
    // Without the routines feature the call says so in the words of a missing method.
    host.close().await;

    let bare = Harness::new().await;
    let error = bare.call("routines.when", vec![json!({"kind": "daily", "time": "08:00"})]).await.unwrap_err();
    assert_eq!(error.message(), "That's not supported on this Botkins host yet.");
    bare.close().await;
}

#[tokio::test]
async fn a_script_command_is_saved_only_with_the_yes_and_the_revision_of_exactly_that_script() {
    let seen = Seen::default();
    let host = Harness::with(
        |registry| {
            let seen = seen.clone();
            registry.answer("skills.saveScript", move |call| {
                seen.lock().push((call.method.to_string(), call.args.0.clone()));
                Ok(json!("backup"))
            });
            registry.answer("skills", |_| Ok(json!({"skills": [{"name": "backup", "command": "script"}]})));
        },
        |terminal| terminal,
    )
    .await;
    let script = json!({"name": "/Backup", "description": "Back up   the notes", "script": "tar czf notes.tgz notes"});
    let review = host.call("skills.review", vec![script.clone()]).await.unwrap();
    assert_eq!(review["name"], json!("backup"));
    assert_eq!(review["description"], json!("Back up the notes"));
    assert_eq!(review["existing"], json!(true));
    let revision = review["revision"].as_str().unwrap().to_owned();
    assert_eq!(revision.len(), 64);

    let none = host.call("skills.saveScript", vec![script.clone()]).await.unwrap_err();
    assert_eq!(none.code(), Some("NEEDS_YES"));
    assert!(none.message().starts_with("A script command runs a script on this computer each time a person types it."), "{}", none.message());
    let wrong = host.call("skills.saveScript", vec![script.clone(), json!({"agreed": true, "revision": "0".repeat(64)})]).await.unwrap_err();
    assert_eq!(
        wrong.message(),
        "The revision is not the one of this script. Run `skills.review` for the script that is to be saved, show it to the person, and give its revision."
    );
    assert!(seen.lock().is_empty());
    // The revision is for the script with the name it replaces, as `skills.review` gave it.
    let mut replacing = script;
    replacing["original"] = json!("backup");
    let saved = host.call("skills.saveScript", vec![replacing, json!({"agreed": true, "revision": revision})]).await.unwrap();
    assert_eq!(saved["name"], json!("backup"));
    assert_eq!(seen.lock().len(), 1);
    // A name that a model provider has is refused by the rules of a script command.
    let reserved = host.call("skills.review", vec![json!({"name": "help", "description": "x", "script": "echo"})]).await.unwrap_err();
    assert_eq!(reserved.message(), "/help is a command that Botkins or a model provider already has. Choose another name.");
    host.close().await;
}

#[tokio::test]
async fn the_apps_own_socket_is_in_its_data_folder_and_refuses_what_only_a_service_does() {
    let dir = tempfile::tempdir().unwrap();
    let opening = bk_core::Opening {
        dir: dir.path().join("data"),
        version: "9.9.9".into(),
        host: Arc::new(bk_core::Headless::default()),
        scrub: None,
        closing: tokio_util::sync::CancellationToken::new(),
    };
    let ws = Workspace::open(opening).unwrap();
    ws.set_registry(Registry::default());
    let terminal: Arc<dyn bk_control::Terminal> = Arc::new(Basic::new("9.9.9", bk_control::logs::Log::in_memory(100), None));
    let said = Mutex::new(Vec::<String>::new());
    let app = bk_control::start::start_app_control(&ws, terminal.clone(), dir.path(), &|line| said.lock().push(line.to_owned())).await.unwrap();
    assert_eq!(app.socket(), dir.path().join("run").join("botkins.sock"));
    let client = bk_control::Client::new(app.socket());
    let error = client.call("config.get", vec![]).await.unwrap_err();
    assert_eq!(error.code(), Some("NOT_IN_THE_APP"));
    assert!(client.call("methods", vec![]).await.is_ok());
    app.close().await;
    assert!(said.lock().is_empty());

    // A path that is too long for a socket is one line, and no socket.
    let long = dir.path().join("x".repeat(120));
    assert!(bk_control::start::start_app_control(&ws, terminal, &long, &|line| said.lock().push(line.to_owned())).await.is_none());
    assert!(said.lock()[0].starts_with("Control socket: not started. The path "), "{:?}", said.lock());
}

/// desktop/test/terminal-cli.test.mjs: a model that Botkins lists itself is told apart in the terminal's rows.
#[tokio::test]
async fn a_supplemental_model_says_that_access_to_it_is_unverified() {
    let listed = json!([{"id": "opus", "name": "Claude Opus", "provider": "claude"}, {"id": "claude-opus-5-6", "name": "Claude Opus 5.6", "provider": "claude", "supplemental": true}]);
    let host = Harness::with(move |registry| registry.answer("models", move |_| Ok(listed.clone())), |terminal| terminal).await;
    let rows = host.call("models", vec![]).await.unwrap();
    assert_eq!((rows[0].get("supplemental"), rows[0].get("access")), (None, None));
    assert_eq!((&rows[1]["supplemental"], &rows[1]["access"]), (&json!(true), &json!("unverified")));
    host.close().await;
}
