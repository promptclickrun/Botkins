//! What one part of the put-together host has to be handed by another. Each part works alone and
//! passes its own tests with nothing in that place, so it is asked for here, of the whole host.

use std::{
    path::Path,
    process::Command,
    sync::{
        Arc,
        atomic::{AtomicUsize, Ordering},
    },
    time::{Duration, SystemTime},
};

use bk_base::{Json as _, Value, json};
use bk_care::{
    release::Release,
    updates::{InstallError, Restart, Updater},
};
use bk_core::{Args, BoxFuture, Call, Caller, Event, Headless, Workspace};
use bk_host::{
    assemble::{AppParts, Assembly, Setting, assemble},
    harness_link::{FromHarness, Serves},
};
use bk_ipc::{Handler, Incoming, Options, Peer, RpcError, reply};
use bk_proto::session::{ask, call as session, tell};
use bk_state::{Bot, Chat, Message, Run};
use bk_upkeep::{
    passes::{Cadence, Ctx, Fut, Pass},
    runner::{ModelAsk, RunOptions},
};
use tokio_util::sync::CancellationToken;

/// Runs the named test in a process that sees no account, installed CLI, key store or real home. The
/// folder it may write in is given to the second run.
fn alone(name: &str, run: impl FnOnce(&Path)) {
    let Some(home) = std::env::var_os("BOTKINS_WIRED_TEST_HOME") else {
        let dir = tempfile::tempdir().unwrap();
        let status = Command::new(std::env::current_exe().unwrap())
            .args(["--exact", name, "--nocapture"])
            .env_clear()
            .env("BOTKINS_WIRED_TEST_HOME", dir.path())
            .env("HOME", dir.path())
            .env("TMPDIR", dir.path())
            .env("USERPROFILE", dir.path())
            .env("PATH", dir.path())
            .env("BOTKINS_SIGNED_OUT", "1")
            .env("BOTKINS_KEY_SOURCE", "file")
            .env("BOTKINS_PROVIDERS", "botkins")
            .env("HTTPS_PROXY", "http://127.0.0.1:9")
            .env("HTTP_PROXY", "http://127.0.0.1:9")
            .env("NO_PROXY", if name.starts_with("local_device_") { "127.0.0.1" } else { "" })
            .envs(std::env::vars_os().filter(|(key, _)| key == "SystemRoot"))
            .status()
            .unwrap();
        assert!(status.success());
        return;
    };
    let folder = tempfile::tempdir_in(home).unwrap();
    run(folder.path());
}

fn runtime() -> tokio::runtime::Runtime {
    tokio::runtime::Builder::new_multi_thread().worker_threads(2).enable_all().build().unwrap()
}

fn setting() -> Setting {
    Setting {
        host: Arc::new(Headless::default()),
        version: "0.0.0".into(),
        trial: true,
        keys: None,
        app: Default::default(),
        link: Default::default(),
        closing: CancellationToken::new(),
    }
}

fn host(dir: &Path) -> Assembly {
    assemble(dir, setting()).unwrap()
}

async fn call(ws: &Arc<Workspace>, method: &str, args: Vec<Value>) -> Value {
    let call = Call { ws: ws.clone(), method: method.into(), args: Args(args), caller: Caller::local(), cancel: CancellationToken::new() };
    ws.call(call).await.unwrap()
}

/// Whether `done` became true within a few seconds.
async fn soon(done: impl Fn() -> bool) -> bool {
    for _ in 0..500 {
        if done() {
            return true;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    false
}

fn add_bot(ws: &Arc<Workspace>, id: &str) {
    ws.write().bots_mut().push(Bot { id: id.into(), name: "Pip".into(), ..Default::default() });
}

#[test]
fn access_taken_from_a_bot_is_looked_at_again_for_outside_agents() {
    alone("access_taken_from_a_bot_is_looked_at_again_for_outside_agents", |dir| {
        runtime().block_on(async {
            let host = host(dir);
            add_bot(&host.ws, "pip");
            let project = call(&host.ws, "createProject", vec![json!({"name": "Web"})]).await;
            call(&host.ws, "setBotAccess", vec![json!("pip"), json!({"projects": [project]})]).await;
            let looked = Arc::new(AtomicUsize::new(0));
            let counted = looked.clone();
            let inbox = host.inbox.delivery.service().unwrap();
            let _listening = inbox.host.on_access_change(move |_| {
                counted.fetch_add(1, Ordering::SeqCst);
            });
            call(&host.ws, "setBotAccess", vec![json!("pip"), json!({"projects": []})]).await;
            assert!(soon(|| looked.load(Ordering::SeqCst) > 0).await, "an outside agent kept what its bot may no longer reach");
        });
    });
}

/// iMessage through a Mac node host needs both ends: the channel asks the owner's other computers, and the node
/// host of each has that computer's iMessage to offer.
#[test]
fn imessage_through_a_node_host_has_both_its_ends() {
    alone("imessage_through_a_node_host_has_both_its_ends", |dir| {
        runtime().block_on(async {
            let host = host(dir);
            add_bot(&host.ws, "pip");
            assert!(host.node.adapters().messages.is_some(), "the node host has no iMessage to offer");
            // No profile is signed in here, so there is no other computer to ask, which is what it says.
            let channel = call(&host.ws, "channelAdd", vec![json!({"kind": "imessage", "botId": "pip", "nodeHostId": "studio"})]).await;
            let said = channel.at("status").text("detail").unwrap_or_default();
            assert!(said.contains("Teamwork peers transport is unavailable"), "{channel}");
            call(&host.ws, "channelRemove", vec![channel.at("id").clone()]).await;
        });
    });
}

/// A file last changed `days` ago.
fn aged(path: &Path, days: u64) {
    std::fs::create_dir_all(path.parent().unwrap()).unwrap();
    std::fs::write(path, "{}").unwrap();
    let then = SystemTime::now() - Duration::from_secs(days * 24 * 60 * 60);
    std::fs::File::options().write(true).open(path).unwrap().set_modified(then).unwrap();
}

#[test]
fn what_is_old_on_disk_goes_at_a_start() {
    alone("what_is_old_on_disk_goes_at_a_start", |dir| {
        // What crashes leave behind, and a trace from before the month the traces are kept.
        let leftovers = ["scratch/checks/old", "scratch/dispatch/botkins-dispatch-old", "harness/claude-tmp/old"].map(|name| dir.join(name));
        leftovers.iter().for_each(|path| aged(path, 2));
        let kept = ["scratch/checks/new", "scratch/dispatch/other-old"].map(|name| dir.join(name));
        aged(&kept[0], 0);
        aged(&kept[1], 2);
        runtime().block_on(async {
            let host = host(dir);
            add_bot(&host.ws, "pip");
            let known = |id: &str| id == "pip";
            let traces = bk_proactive::traces::Store { dir, known: &known };
            let long_ago = bk_base::now_ms() - 40 * 24 * 60 * 60 * 1000;
            let input = json!({"at": long_ago, "person": "owner", "wakeReason": "timer", "outcome": "deferred"});
            bk_proactive::traces::append_trace(&traces, "pip", &input, long_ago).unwrap();
            let file = dir.join("memory/pip").read_dir().unwrap().next().unwrap().unwrap().path();
            assert!(std::fs::read_to_string(&file).unwrap().contains("deferred"), "the old trace was written");
            host.start().await;
            assert!(leftovers.iter().all(|path| !path.exists()), "a crash's leftovers were kept");
            assert!(kept.iter().all(|path| path.exists()), "something in use was removed");
            assert!(soon(|| !std::fs::read_to_string(&file).unwrap_or_default().contains("deferred")).await, "an old trace was kept");
            host.stop().await.unwrap();
        });
    });
}

#[test]
fn an_unused_session_record_goes_a_minute_after_a_start() {
    alone("an_unused_session_record_goes_a_minute_after_a_start", |dir| {
        let (old, new) = (dir.join("session-prompts/old.json"), dir.join("session-prompts/new.json"));
        aged(&old, 31);
        aged(&new, 1);
        // The clock is held, so the minute passes as soon as nothing else is left to do.
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().start_paused(true).build().unwrap();
        runtime.block_on(async {
            let host = host(dir);
            host.start().await;
            tokio::time::sleep(Duration::from_secs(61)).await;
            assert!(soon(|| !old.exists()).await, "a record no session used for a month was kept");
            assert!(new.exists());
            host.stop().await.unwrap();
        });
    });
}

#[test]
fn what_a_bot_does_on_the_screen_reaches_the_screen_that_is_watched() {
    alone("what_a_bot_does_on_the_screen_reaches_the_screen_that_is_watched", |dir| {
        runtime().block_on(async {
            let host = host(dir);
            let around = host.computer.neighbours();
            (around.activity)(json!({"botId": "pip", "summary": "Clicked Save"}), None);
            let shown = host.linked.screen.screen().recent_activity().expect("a phone would not see what the bot did");
            assert_eq!(shown["summary"], "Clicked Save");
            assert!(!(around.viewing)(), "nobody is watching");
            host.linked.screen.screen().watch("phone", None);
            assert!((around.viewing)(), "no picture would be taken for the phone that watches");
        });
    });
}

#[test]
fn a_used_quota_reset_lifts_the_plan_s_holds() {
    alone("a_used_quota_reset_lifts_the_plan_s_holds", |dir| {
        let mut holds = bk_models::failover::ModelHolds::open(Some(&dir.join("model-holds.json")), bk_base::now_ms(), None);
        for provider in ["codex", "openrouter"] {
            holds.record("quota", &json!({"provider": provider, "model": "a"}), None, None, bk_base::now_ms()).unwrap();
        }
        runtime().block_on(async {
            let host = host(dir);
            host.ws.tell(Event::Told { name: "provider.quotaReset", about: json!({"provider": "codex"}) });
            let held = call(&host.ws, "modelHolds", Vec::new()).await;
            let providers: Vec<&str> = held.as_array().unwrap().iter().map(|hold| hold["provider"].as_str().unwrap()).collect();
            assert_eq!(providers, ["openrouter"], "the reset plan is still waited for");
        });
    });
}

/// An app that replaces itself, which finds nothing by itself.
struct Releases;

impl Updater for Releases {
    fn in_trial(&self) -> bool {
        true
    }

    fn latest(&self) -> BoxFuture<Result<Release, String>> {
        Box::pin(async { Err("no release is looked for here".to_owned()) })
    }

    fn restart(&self, _restart: Restart) -> BoxFuture<Result<(), InstallError>> {
        Box::pin(async { Ok(()) })
    }
}

#[test]
fn a_newer_release_is_told_to_the_phones() {
    alone("a_newer_release_is_told_to_the_phones", |dir| {
        runtime().block_on(async {
            let app = AppParts { updater: Some(Arc::new(Releases)), ..Default::default() };
            let host = assemble(dir, Setting { app, ..setting() }).unwrap();
            assert!(host.care.updates.as_ref().is_some_and(|updates| updates.watched()), "no phone would hear of a newer release");
        });
    });
}

#[test]
fn a_question_still_waiting_is_there_after_a_restart() {
    alone("a_question_still_waiting_is_there_after_a_restart", |dir| {
        runtime().block_on(async {
            let first = host(dir);
            add_bot(&first.ws, "pip");
            let made = call(&first.ws, "createChat", vec![json!("pip")]).await;
            let chat = made.as_str().or_else(|| made["id"].as_str()).unwrap().to_owned();
            let question = json!({"kind": "question", "chatId": chat, "botId": "pip", "title": "Which one?", "choices": ["This", "That"]});
            let id = first.ws.asks.guest_ask(&first.ws, question.as_object().unwrap().clone());
            first.stop().await.unwrap();

            let again = host(dir);
            let waiting = |ws: &Arc<Workspace>| ws.asks.views().iter().any(|view| view["id"] == id.as_str());
            assert!(waiting(&again.ws), "the question was lost with the program that asked it");
            // What is written next must still hold it.
            let other = json!({"kind": "question", "chatId": chat, "botId": "pip", "title": "And this?", "choices": []});
            again.ws.asks.guest_ask(&again.ws, other.as_object().unwrap().clone());
            again.stop().await.unwrap();
            assert!(waiting(&host(dir).ws), "the next save dropped the question");
        });
    });
}

/// A computer that shows notifications, and keeps them.
#[derive(Default)]
struct Shows(std::sync::Mutex<Vec<Value>>);

impl bk_core::Host for Shows {
    fn info(&self) -> Value {
        json!({"version": "0.0.0", "platform": "darwin"})
    }
    fn notify(&self, notification: Value) -> bool {
        self.0.lock().unwrap().push(notification);
        true
    }
    fn can_notify(&self) -> bool {
        true
    }
}

/// A routine that was at work when Botkins closed, and can't go on, leaves its chat unread until the person has seen it. An
/// alert comes only where the person has alerts on.
#[test]
fn a_routine_that_a_restart_cut_off_is_unread_and_alerts_where_it_may() {
    alone("a_routine_that_a_restart_cut_off_is_unread_and_alerts_where_it_may", |dir| {
        runtime().block_on(async {
            const NAMES: [&str; 4] = ["Loud", "Quiet", "Loud script", "Quiet script"];
            let first = host(dir);
            add_bot(&first.ws, "pip");
            {
                let mut state = first.ws.write();
                let then = bk_base::now_ms() - 3 * 60 * 60 * 1000;
                for (at, name) in NAMES.into_iter().enumerate() {
                    let (chat, run, schedule) = (format!("c{at}"), format!("r{at}"), format!("s{at}"));
                    let mut entry = json!({"id": schedule, "name": name, "prompt": "Look at the news.", "routine": true, "enabled": true, "recurring": true,
                        "cadence": {"kind": "daily", "time": "09:00"}, "nextAt": bk_base::now_ms() + 24 * 60 * 60 * 1000});
                    if name.starts_with("Quiet") {
                        entry["notify"] = json!(false);
                    }
                    let mut held =
                        Chat { id: chat.clone(), bot_id: "pip".into(), title: Some(name.into()), time: then, schedules: Some(vec![entry]), ..Chat::default() };
                    held.messages.push(Message {
                        role: "user".into(),
                        text: Some("Look at the news.".into()),
                        run_id: Some(run.clone()),
                        time: Some(then),
                        ..Message::default()
                    });
                    state.push_chat(held);
                    let mut working = Run { id: run, chat_id: chat, title: Some(name.into()), time: then, status: "Working".into(), ..Run::default() };
                    working.extra.insert("trigger".into(), "scheduled".into());
                    working.extra.insert("scheduleId".into(), schedule.into());
                    if name.ends_with("script") {
                        working.extra.insert("scriptRunning".into(), true.into());
                    } else {
                        working.extra.insert("recovery".into(), json!({"seenAt": then}));
                    }
                    state.add_run(working);
                }
            }
            first.stop().await.unwrap();

            let started = |shows: &Arc<Shows>| assemble(dir, Setting { host: shows.clone(), ..setting() }).unwrap();
            let listed = |ws: &Arc<Workspace>| -> Vec<(bool, Value)> {
                let state = ws.read();
                let row = |at: usize| state.chat(&format!("c{at}")).unwrap();
                (0..NAMES.len()).map(|at| (bk_core::rules::is_unread(row(at)), row(at).extra.get("unreadFor").cloned().unwrap_or_default())).collect()
            };
            let shows = Arc::new(Shows::default());
            let again = started(&shows);
            again.start().await;
            assert!(soon(|| again.ws.read().runs().iter().all(|run| run.status == "Interrupted")).await);
            assert_eq!(listed(&again.ws), vec![(true, json!("interrupted")); 4], "every one is unread, with alerts or without");
            assert!(soon(|| shows.0.lock().unwrap().len() >= 2).await, "{:?}", shows.0);
            tokio::time::sleep(Duration::from_millis(300)).await;
            let mut told: Vec<(String, String)> =
                shows.0.lock().unwrap().iter().map(|shown| (shown["title"].as_str().unwrap().to_owned(), shown["body"].as_str().unwrap().to_owned())).collect();
            told.sort();
            assert_eq!(
                told,
                [
                    (
                        "Pip · Loud".to_owned(),
                        "Interrupted: Botkins was closed for more than two hours during this reply. Send the message again if it is still needed.".to_owned()
                    ),
                    ("Pip · Loud script".to_owned(), "Interrupted: Botkins closed while the script ran.".to_owned()),
                ],
                "a routine without alerts gives none"
            );
            // The person looks at one. A routine's chat can't be marked unread by hand.
            call(&again.ws, "setChatFlags", vec![json!("c0"), json!({"unread": false})]).await;
            call(&again.ws, "setChatFlags", vec![json!("c0"), json!({"unread": true})]).await;
            let seen = [(false, Value::Null), (true, json!("interrupted")), (true, json!("interrupted")), (true, json!("interrupted"))];
            assert_eq!(listed(&again.ws), seen);
            again.stop().await.unwrap();

            // The others wait through the next start, which tells nothing twice.
            let shows = Arc::new(Shows::default());
            let last = started(&shows);
            last.start().await;
            assert_eq!(listed(&last.ws), seen);
            call(&last.ws, "markChatsRead", vec![json!(["c1", "c2", "c3"])]).await;
            assert_eq!(listed(&last.ws), vec![(false, Value::Null); 4]);
            tokio::time::sleep(Duration::from_millis(300)).await;
            assert!(shows.0.lock().unwrap().is_empty(), "{:?}", shows.0);
            last.stop().await.unwrap();
        });
    });
}

/// A harness that runs these tools of a session as soon as it is asked something there, and keeps
/// what it was opened with and what they answered.
#[derive(Clone, Default)]
struct UsesTools {
    opened: Arc<std::sync::Mutex<Vec<Value>>>,
    tools: Arc<Vec<(&'static str, Value)>>,
    peer: Arc<std::sync::OnceLock<Peer>>,
    answers: Arc<std::sync::Mutex<Vec<Value>>>,
}

impl Handler for UsesTools {
    fn request(&self, asked: Incoming, _cancel: CancellationToken) -> bk_ipc::BoxFuture<Result<Box<serde_json::value::RawValue>, RpcError>> {
        let me = self.clone();
        Box::pin(async move {
            let params: Value = asked.parse()?;
            match asked.method.as_str() {
                session::OPEN => {
                    me.opened.lock().unwrap().push(params.clone());
                    reply(&json!({"resumed": false, "harness": "botkins", "model": {}}))
                }
                session::SEND => {
                    for (name, args) in me.tools.iter() {
                        let used = json!({"sessionId": params["sessionId"], "callId": name, "name": name, "args": args});
                        let answer: Value = me.peer.get().unwrap().request(ask::TOOL, &used).await?;
                        me.answers.lock().unwrap().push(answer);
                    }
                    reply(&json!({"text": "{}"}))
                }
                _ => reply(&Value::Null),
            }
        })
    }

    fn event(&self, _: Incoming) -> bk_ipc::BoxFuture<()> {
        Box::pin(async {})
    }
}

/// Puts a stand-in harness on the host, as the host's own connects.
fn with_harness(host: &Assembly, harness: UsesTools) {
    let (ours, theirs) = tokio::io::duplex(1 << 20);
    let (read, write) = tokio::io::split(ours);
    let from = FromHarness::new(Arc::downgrade(&host.ws), Arc::downgrade(&host.engine), host.care.disk.clone(), host.harness.clone(), host.plans.copilot());
    let peer = Peer::connect(read, write, from, Options::default());
    let serves = Serves { ws: Arc::downgrade(&host.ws), plans: host.plans.clone(), scrubbing: host.scrubbing.clone(), link: host.harness.clone() };
    tokio::spawn(serves.serve(peer, 1));
    let (read, write) = tokio::io::split(theirs);
    let held = harness.peer.clone();
    let _ = held.set(Peer::connect(read, write, harness, Options::default()));
}

/// The model the stand-in answers for, of a provider that is switched on.
fn scripted() -> Value {
    json!({"provider": "openrouter", "model": "scripted"})
}

/// A pass that asks the model one thing, with the bot's own tools and one of its own that says which
/// work of a turn calls it.
struct Asks(Arc<std::sync::Mutex<String>>);

impl Pass for Asks {
    fn id(&self) -> &str {
        "asks"
    }
    fn scopes(&self) -> &[&'static str] {
        &["bot"]
    }
    fn cadence(&self) -> Cadence {
        Cadence::Nightly
    }
    fn model(&self) -> Option<Value> {
        Some(scripted())
    }
    fn run<'a>(&'a self, ctx: &'a Ctx) -> Fut<'a, bk_base::Result<Option<Value>>> {
        Box::pin(async move {
            let seen = self.0.clone();
            let who = bk_core::Tool::new("who", "Says who works.", json!({"type": "object"}), move |used| {
                let seen = seen.clone();
                async move {
                    *seen.lock().unwrap() = used.turn.child_id.clone().unwrap_or_default();
                    Ok(bk_core::Answer::Text("ok".into()))
                }
            });
            ctx.ask_model(ModelAsk { prompt: "Look.".into(), tools: vec![who], routine: true, ..ModelAsk::default() }).await?;
            Ok(None)
        })
    }
}

/// A pass of upkeep works with the bot's tools from a turn of its own. It is work that goes on, so a
/// tool that looks whether its turn still does has to take it for one.
#[test]
fn a_pass_of_upkeep_can_use_the_bots_tools() {
    alone("a_pass_of_upkeep_can_use_the_bots_tools", |dir| {
        runtime().block_on(async {
            let host = host(dir);
            add_bot(&host.ws, "pip");
            host.ws.write().add_chat(bk_core::rules::new_main_chat("pip", "owner"));
            host.ws.write().settings_mut()["providers"] = json!({"openrouter": {"enabled": true}});
            let harness = UsesTools { tools: Arc::new(vec![("who", json!({})), ("memory_search", json!({"query": "tea"}))]), ..Default::default() };
            let answers = harness.answers.clone();
            with_harness(&host, harness);
            let seen: Arc<std::sync::Mutex<String>> = Arc::default();
            host.upkeep.upkeep.register_pass(Arc::new(Asks(seen.clone()))).unwrap();
            let run = host.upkeep.upkeep.run_pass("asks", RunOptions { bot_id: Some("pip".into()), force: true, ..RunOptions::default() });
            let ran = tokio::time::timeout(Duration::from_secs(30), run).await.expect("the pass ends").unwrap();
            let answered = answers.lock().unwrap().clone();
            assert_eq!(answered.len(), 2, "no tools were asked for: {ran}");
            assert_ne!(answered[1]["isError"], true, "the tool refused the pass: {}", answered[1]);
            // Nothing of it stays live.
            let worked = seen.lock().unwrap().clone();
            assert!(!worked.is_empty() && !host.ws.children().is_live(&worked));
        });
    });
}

/// The review of what a bot learned has tools of its own, and what the person switched off for the bot
/// is switched off there too.
#[test]
fn the_review_has_no_tool_that_was_switched_off_for_the_bot() {
    alone("the_review_has_no_tool_that_was_switched_off_for_the_bot", |dir| {
        runtime().block_on(async {
            let host = host(dir);
            add_bot(&host.ws, "pip");
            host.ws.write().add_chat(bk_core::rules::new_main_chat("pip", "owner"));
            host.ws.write().settings_mut()["providers"] = json!({"openrouter": {"enabled": true}});
            host.ws.write().bot_mut("pip").unwrap().model = scripted().as_object().cloned();
            call(&host.ws, "setBotToolPolicy", vec![json!("pip"), json!("memory"), json!("off")]).await;
            let harness = UsesTools::default();
            let opened = harness.opened.clone();
            with_harness(&host, harness);
            let now = bk_base::now_ms();
            let plan = bk_learning::climber::Plan { mode: "full".into(), reasons: vec!["asked".into()], through: now, ..Default::default() };
            let review = host.learning.climber.retro(&host.ws, "pip", plan, now);
            tokio::time::timeout(Duration::from_secs(30), review).await.expect("the review ends").unwrap();
            let opened = opened.lock().unwrap().clone();
            let tools: Vec<&str> =
                opened.iter().flat_map(|spec| spec["spec"]["tools"].as_array().into_iter().flatten()).filter_map(|tool| tool["name"].as_str()).collect();
            assert!(tools.contains(&"hill_score"), "the review was not asked: {tools:?}");
            assert!(!tools.iter().any(|name| name.starts_with("memory_")), "switched off, and still there: {tools:?}");
        });
    });
}

/// A member who leaves takes the app accounts they connected with them.
#[test]
fn a_member_who_leaves_takes_their_app_accounts_along() {
    alone("a_member_who_leaves_takes_their_app_accounts_along", |dir| {
        runtime().block_on(async {
            let host = host(dir);
            let mut team = host.linked.host.team_value();
            team["members"] = json!([{"id": "m1", "name": "Sam"}]);
            host.linked.host.set_team(team).unwrap();
            let account = |id: &str, person: &str| json!({"id": id, "name": id, "person": person, "type": "stdio", "command": "true", "enabled": false});
            *host.ws.write().key_mut("mcpServers") = json!([account("sams", "m1"), account("mine", "owner")]);
            call(&host.ws, "link.team.removeMember", vec![json!("m1")]).await;
            let left: Vec<Value> = host.ws.read().key("mcpServers").as_array().unwrap().iter().map(|server| server["id"].clone()).collect();
            assert_eq!(left, [json!("mine")], "their account stayed behind");
        });
    });
}

/// A run in the harness process that can't write for the disk's sake shows on the Home screen.
#[test]
fn a_full_disk_the_harness_meets_is_the_workspaces_to_show() {
    alone("a_full_disk_the_harness_meets_is_the_workspaces_to_show", |dir| {
        runtime().block_on(async {
            let host = host(dir);
            let harness = UsesTools::default();
            with_harness(&host, harness.clone());
            assert!(soon(|| harness.peer.get().is_some()).await);
            let told = json!({"folder": "/scratch/claude-tmp", "code": "ENOSPC", "from": "Claude Code runs"});
            harness.peer.get().unwrap().event(tell::DISK, &told).await.unwrap();
            let problems = || host.care.disk.problems();
            assert!(soon(|| !problems().is_empty()).await, "nobody heard of the full disk");
            assert_eq!(problems()[0]["folder"], "/scratch/claude-tmp");
            assert_eq!(problems()[0]["from"], "Claude Code runs");
        });
    });
}

/// A check is told what its person may know: the owner's knows the bot's memory, a member's doesn't.
#[test]
fn only_the_owners_check_is_told_what_the_bot_remembers() {
    alone("only_the_owners_check_is_told_what_the_bot_remembers", |dir| {
        runtime().block_on(async {
            let host = host(dir);
            add_bot(&host.ws, "pip");
            call(&host.ws, "setBotMemory", vec![json!("pip"), json!("fixture: the spare key is under the pot\n")]).await;
            host.ws.write().add_chat(bk_core::rules::new_main_chat("pip", "owner"));
            let chat = host.ws.read().chats().first().unwrap().id.clone();
            let briefed = |person: &str| {
                let mut run = bk_state::Run { id: format!("check-{person}"), ..bk_state::Run::default() };
                run.extra.insert("recovery".into(), json!({"proactiveCheck": {"person": person}}));
                let begin =
                    bk_core::Begin { chat_id: chat.clone(), bot_id: "pip".into(), run_id: run.id.clone(), own_run: Some(run), ..bk_core::Begin::default() };
                let turn = bk_core::Turn::new(&host.ws, begin);
                host.ws.proactive().briefing(&host.ws, &turn, None).expect("a check has a briefing")
            };
            assert!(briefed("owner").context.contains("spare key"), "{:?}", briefed("owner"));
            let member = briefed("m1");
            assert_eq!(member.context, "");
            assert!(member.instructions.ends_with("Return only the requested JSON.\n\n"), "{member:?}");
        });
    });
}

/// The keys the harness made for its run are hidden by the workspace too.
#[test]
fn the_workspace_hides_the_keys_the_harness_made() {
    alone("the_workspace_hides_the_keys_the_harness_made", |dir| {
        runtime().block_on(async {
            let host = host(dir);
            let harness = UsesTools::default();
            with_harness(&host, harness.clone());
            assert!(soon(|| harness.peer.get().is_some()).await);
            let text = "the gateway wants fixture-run-key-0001 in its header";
            harness.peer.get().unwrap().event(tell::SECRETS, &json!({"values": ["fixture-run-key-0001"]})).await.unwrap();
            let hidden = || !host.scrubbing.scrub_output(text).contains("fixture-run-key-0001");
            assert!(soon(hidden).await, "{}", host.scrubbing.scrub_output(text));
        });
    });
}

#[test]
fn a_browser_the_person_takes_over_is_counted() {
    alone("a_browser_the_person_takes_over_is_counted", |dir| {
        runtime().block_on(async {
            let host = host(dir);
            // What the working tab calls when the person takes the browser over.
            let mut stop = None;
            host.browser.working().connect(|neighbours| stop = neighbours.pause_computer.clone());
            stop.expect("the computer stops for the person")().await;
            let counted = call(&host.ws, "workspaceStats", vec![]).await["automation"].clone();
            assert_eq!((&counted["takeovers"], &counted["takeoverReasons"]), (&json!(1), &json!({"other": 1})), "{counted}");
        });
    });
}

#[test]
fn every_call_a_device_may_make_is_answered() {
    // The Pi harness's packages were left out on purpose: the list of them is answered (empty), changes to it are not.
    const LEFT_OUT: [&str; 2] = ["piPackages.setEnabled", "piPackages.remove"];
    alone("every_call_a_device_may_make_is_answered", |dir| {
        runtime().block_on(async {
            let host = host(dir);
            let registry = host.ws.registry();
            let unanswered: Vec<&str> = bk_methods::methods::remote_methods().iter().copied().filter(|name| !registry.has(name)).collect();
            assert_eq!(unanswered, LEFT_OUT, "every other call is registered by the feature that answers it");
        });
    });
}

#[test]
fn a_workflow_task_can_name_an_outside_agent() {
    alone("a_workflow_task_can_name_an_outside_agent", |dir| {
        runtime().block_on(async {
            let host = host(dir);
            add_bot(&host.ws, "pip");
            // An agent from outside, as one is let in: an invitation, taken up under a name.
            let principals = host.inbox.delivery.principals().unwrap();
            let owner = bk_inbox::principals::Actor::owner();
            let (_, code) = principals.create_invitation(&json!({}), &owner).unwrap();
            let scout = principals.enroll(&json!(code), &json!({"name": "Scout"})).unwrap().expect("enrolled");

            let step = json!({"id": "file", "kind": "output", "label": "File it", "config": {"destination": "task", "action": "create", "title": "Look into it", "assignee": "@Scout"}});
            let nodes = json!([{"id": "start", "kind": "trigger", "triggerKind": "manual"}, step]);
            let workflow = call(&host.ws, "workflowCreate", vec![json!({"name": "Filing", "nodes": nodes, "edges": [{"from": "start", "to": "file"}]})]).await;
            let run = call(&host.ws, "workflowRun", vec![workflow["id"].clone()]).await;
            let ran = || {
                let state = host.ws.read();
                let found = state.docs(bk_state::Docs::WorkflowRuns).iter().find(|held| held.get("id") == run.get("id")).cloned();
                found.filter(|held| held["status"] != "running")
            };
            assert!(soon(|| ran().is_some()).await);
            let ran = ran().unwrap();
            assert_eq!(ran["status"], "completed", "{ran}");
            let tasks = host.ws.read().docs(bk_state::Docs::Tasks).to_vec();
            assert_eq!(tasks[0]["assignee"], json!({"kind": "external", "id": scout.principal_id}), "{tasks:?}");
        });
    });
}

#[test]
fn no_part_of_the_host_takes_over_a_call_unnoticed() {
    // Each is answered twice, and the later answer is the one wanted.
    const TAKEN_OVER: [&str; 5] = [
        // The tool servers' own handlers know which saved sign-in is a server's (`bk-secure` does not).
        "credentials",
        "removeCredential",
        "resetVault",
        // It adds the Decision model and computer use to the engine's own, which it calls.
        "setModel",
        // Both ask the saved credentials.
        "workflowCredentialChoices",
    ];
    alone("no_part_of_the_host_takes_over_a_call_unnoticed", |dir| {
        runtime().block_on(async {
            assert_eq!(host(dir).ws.registry().replaced(), TAKEN_OVER);
        });
    });
}

/// A host with a bot, its chat with the owner, an outside agent that was let in, and a harness that answers.
struct WithScout {
    host: Assembly,
    chat: String,
    scout: String,
    caller: bk_inbox::principals::Caller,
    /// What the tools a turn used answered.
    answers: Arc<std::sync::Mutex<Vec<Value>>>,
}

async fn with_scout(dir: &Path, tools: Vec<(&'static str, Value)>) -> WithScout {
    let host = host(dir);
    add_bot(&host.ws, "pip");
    let chat = {
        let mut state = host.ws.write();
        state.settings_mut()["providers"] = json!({"openrouter": {"enabled": true}});
        state.settings_mut()["model"] = scripted();
        state.settings_mut()["aiSharing"] = json!("allow");
        let made = bk_core::rules::new_main_chat("pip", "owner");
        let id = made.id.clone();
        state.add_chat(made);
        id
    };
    let principals = host.inbox.delivery.principals().unwrap();
    let owner = bk_inbox::principals::Actor::owner();
    let pip = json!({"mode": "selected", "ids": ["pip"]});
    let grants = json!({"bots": {"view": pip, "send": pip, "receive": pip}, "resources": {"tasks": {"mode": "all", "actions": ["read", "write"]}}});
    let (_, code) = principals.create_invitation(&json!({"overrides": grants}), &owner).unwrap();
    let issued = principals.enroll(&json!(code), &json!({"name": "Scout"})).unwrap().expect("enrolled");
    let caller = principals.authenticate(Some(&issued.token)).unwrap().expect("a caller");
    let harness = UsesTools { tools: Arc::new(tools), ..UsesTools::default() };
    let answers = harness.answers.clone();
    with_harness(&host, harness);
    WithScout { host, chat, scout: issued.principal_id, caller, answers }
}

impl WithScout {
    /// The run with this title, once it is over.
    async fn over(&self, title: &str) -> bk_state::Run {
        let found = || self.host.ws.read().runs().iter().find(|run| run.title.as_deref().is_some_and(|held| held.contains(title))).cloned();
        let over = soon(|| found().is_some_and(|run| run.status != "Working")).await;
        assert!(over, "“{title}” goes on: {:?}", self.host.ws.read().runs().iter().map(|run| (run.title.clone(), run.status.clone())).collect::<Vec<_>>());
        found().unwrap()
    }

    /// Sends a message as the person at the window does, and gives the run it started once that is over.
    async fn says(&self, text: &str) -> bk_state::Run {
        call(&self.host.ws, "send", vec![json!(self.chat), json!(text)]).await;
        self.over(text).await
    }

    fn inbox(&self) -> Arc<bk_inbox::service::InboxService> {
        self.host.inbox.delivery.service().unwrap()
    }

    /// The requests bots made that wait for the agent.
    fn open(&self) -> Vec<Value> {
        self.inbox().host.open_requests().unwrap()
    }

    fn act(&self, input: Value) -> Value {
        self.inbox().external.mutate(&self.caller, "pip", &input).unwrap()
    }

    /// The agent takes a request and completes it.
    fn answers(&self, request: &Value, text: &str) {
        let key = |step: &str| json!(format!("{step}:{request}"));
        let claimed = self.act(json!({"version": 1, "type": "claim", "requestId": request, "idempotencyKey": key("claim")}));
        let lease = claimed["leaseId"].clone();
        self.act(json!({"version": 1, "type": "acknowledge", "requestId": request, "leaseId": lease, "idempotencyKey": key("take")}));
        self.act(json!({"version": 1, "type": "complete", "requestId": request, "leaseId": lease, "text": text, "idempotencyKey": key("done")}));
    }

    fn task(&self, id: &Value) -> Value {
        self.host.ws.read().docs(bk_state::Docs::Tasks).iter().find(|task| task["id"] == *id).cloned().unwrap_or_default()
    }
}

// Preview 0.18.1-preview.1 ended every turn of a workspace that had let an outside agent in.
#[test]
fn an_ordinary_turn_goes_on_beside_an_outside_agent() {
    alone("an_ordinary_turn_goes_on_beside_an_outside_agent", |dir| {
        runtime().block_on(async {
            let at = with_scout(dir, Vec::new()).await;
            for text in ["Good morning.", "And how are you?"] {
                let run = at.says(text).await;
                assert_eq!((run.status.as_str(), run.detail.as_deref()), ("Completed", Some("")), "{run:?}");
            }
            assert!(at.open().is_empty());
        });
    });
}

#[test]
fn an_outside_agent_is_offered_and_written_to_from_a_chat() {
    alone("an_outside_agent_is_offered_and_written_to_from_a_chat", |dir| {
        runtime().block_on(async {
            let at = with_scout(dir, Vec::new()).await;
            // What the message box offers after an "@".
            let offered = call(&at.host.ws, "mentionables", vec![json!(at.chat), json!("pip")]).await;
            assert_eq!(offered["externalNames"], json!(["Scout"]), "{offered}");
            // A message to it is a request in its Inbox, and a run of its own.
            let run = at.says("@Scout please look into it").await;
            assert_eq!(run.status, "Completed", "{run:?}");
            assert_eq!(run.extra["teamwork"][0]["botId"], json!(at.scout), "{run:?}");
            let open = at.open();
            assert_eq!((open.len(), &open[0]["principalId"], &open[0]["chatId"]), (1, &json!(at.scout), &json!(at.chat)), "{open:?}");
            // Its answer comes back to the chat: the ask is answered and the bot hears of it.
            at.answers(&open[0]["requestId"], "@Pip It is done.");
            let answered = || at.host.ws.read().run(&run.id).map(|run| run.extra["teamwork"][0].clone()).filter(|ask| ask["status"] == "answered");
            assert!(soon(|| answered().is_some()).await, "{:?}", at.host.ws.read().run(&run.id));
            assert_eq!(answered().unwrap()["reply"], json!("@Pip It is done."));
            let heard = || at.host.ws.read().runs().iter().find(|held| held.extra.get("childOf") == Some(&json!(run.id))).cloned();
            assert!(soon(|| heard().is_some_and(|run| run.status != "Working")).await, "the bot did not hear of it");
            assert_eq!(heard().unwrap().status, "Completed");
            assert!(at.open().is_empty());
        });
    });
}

// In 0.18.1-preview.2 a message with a phone's own apostrophe as its ninth letter was never taken.
#[test]
fn a_message_is_taken_whatever_letters_it_has() {
    alone("a_message_is_taken_whatever_letters_it_has", |dir| {
        runtime().block_on(async {
            let mut at = with_scout(dir, Vec::new()).await;
            let ordinary = call(&at.host.ws, "createChat", vec![json!("pip")]).await;
            let main = at.chat.clone();
            for chat in [main.clone(), ordinary["id"].as_str().or(ordinary.as_str()).expect("a chat").to_owned()] {
                at.chat = chat;
                for letter in ["\u{2019}", "\u{1F331}", "\u{e9}"] {
                    // Each place where the letter has a byte before the tenth and one after it, and the ones beside those.
                    for before in 10 - letter.len()..=10 {
                        let text = format!("{}{letter}s {} to say", &"Wednesdays"[..before], at.chat.len());
                        let run = at.says(&text).await;
                        assert_eq!((run.status.as_str(), run.detail.as_deref()), ("Completed", Some("")), "{text}: {run:?}");
                    }
                }
            }
            // The long way to write to an outside agent, in any letter case.
            at.chat = main;
            for (said, name) in ["@external:Scout", "@External:scout", "@EXTERNAL:SCOUT"].into_iter().zip(["one", "two", "three"]) {
                call(&at.host.ws, "send", vec![json!(at.chat), json!(format!("{said} look at number {name}\u{2019}s side"))]).await;
                let run = at.over(&format!("number {name}\u{2019}s side")).await;
                assert_eq!(run.extra["teamwork"][0]["botId"], json!(at.scout), "{said}: {run:?}");
            }
            assert_eq!(at.open().len(), 3);
        });
    });
}

#[test]
fn a_bot_asks_an_outside_agent_with_its_tools() {
    alone("a_bot_asks_an_outside_agent_with_its_tools", |dir| {
        runtime().block_on(async {
            let tools = vec![
                ("delegate_teammate", json!({"teammate": "@Scout", "message": "What did you find?"})),
                ("tool_call", json!({"name": "inbox_send", "args": {"text": "@Scout And what else?", "idempotencyKey": "one"}})),
            ];
            let at = with_scout(dir, tools).await;
            let run = at.says("Ask around, please.").await;
            assert_eq!((run.status.as_str(), run.detail.as_deref()), ("Completed", Some("")), "{run:?}");
            assert_eq!(run.extra["teamwork"][0]["botId"], json!(at.scout), "{run:?}");
            let open = at.open();
            assert_eq!(open.len(), 2, "{:?}", at.answers.lock().unwrap()[1]);
            assert!(open.iter().all(|request| request["principalId"] == json!(at.scout) && request["chatId"] == json!(at.chat)), "{open:?}");
        });
    });
}

#[test]
fn a_task_goes_to_an_outside_agent_and_its_answer_comes_back() {
    alone("a_task_goes_to_an_outside_agent_and_its_answer_comes_back", |dir| {
        runtime().block_on(async {
            let at = with_scout(dir, Vec::new()).await;
            at.host.start().await;
            let who = json!({"kind": "external", "id": at.scout});
            let made = json!({"title": "Total it up", "status": "ready", "assignee": who});
            let id = call(&at.host.ws, "saveTask", vec![made.clone()]).await;
            assert!(soon(|| at.task(&id)["externalDispatch"]["requestId"].is_string()).await, "{}", at.task(&id));
            at.answers(&at.task(&id)["externalDispatch"]["requestId"], "@Pip It is 42.");
            assert!(soon(|| at.task(&id)["status"] == "review").await, "{}", at.task(&id));
            assert_eq!(at.task(&id)["result"], json!("It is 42."), "{}", at.task(&id));

            // One that is stopped takes its request back.
            let id = call(&at.host.ws, "saveTask", vec![made]).await;
            assert!(soon(|| at.task(&id)["externalDispatch"]["requestId"].is_string()).await, "{}", at.task(&id));
            assert_eq!(at.open().len(), 1);
            call(&at.host.ws, "stop", vec![at.task(&id)["chatId"].clone()]).await;
            assert_eq!(at.task(&id)["problem"], json!("Stopped"), "{}", at.task(&id));
            assert!(soon(|| at.open().is_empty()).await, "{:?}", at.open());
        });
    });
}

// The state and the Inbox each have a lock. Taken in both orders, two threads wait for each other forever.
#[test]
fn turns_and_an_outside_agent_do_not_wait_for_each_other() {
    alone("turns_and_an_outside_agent_do_not_wait_for_each_other", |dir| {
        let runtime = runtime();
        let at = Arc::new(runtime.block_on(with_scout(dir, Vec::new())));
        let done = Arc::new(AtomicUsize::new(0));
        let works: [fn(&WithScout, usize); 5] = [
            // The agent looks into its Inbox and writes to the bot.
            |at, round| {
                at.inbox().external.available(&at.caller, "pip", &json!({})).unwrap();
                at.act(json!({"version": 1, "type": "request", "text": format!("@Pip Number {round}"), "idempotencyKey": format!("n{round}")}));
            },
            // The host takes what waits, and looks at access again.
            |at, _| at.host.inbox.delivery.pump(),
            |at, _| at.host.inbox.delivery.recheck_access(None),
            // A chat shows whom it may write to, and a board hands work over, with the state in hand.
            |at, _| {
                let state = at.host.ws.read();
                assert!(at.host.inbox.outside().can_request(&state, &at.scout, "pip", &at.chat));
            },
            |at, round| {
                let (work, state) = (at.host.inbox.external_work(), at.host.ws.write());
                let turn = format!("ext-task:t{round}:a");
                let sent = work.send(&state, &at.scout, "pip", &at.chat, &turn, "@Scout Please", &turn, &[]).unwrap();
                let dispatch = json!({"requestId": sent["requestId"], "principalId": at.scout, "botId": "pip", "chatId": at.chat, "turnId": turn});
                assert!(work.collect(&state, &dispatch)["revoked"].is_null());
            },
        ];
        for work in works {
            let (at, done, handle) = (at.clone(), done.clone(), runtime.handle().clone());
            std::thread::spawn(move || {
                let _entered = handle.enter();
                (0..40).for_each(|round| work(&at, round));
                done.fetch_add(1, Ordering::SeqCst);
            });
        }
        let ended = runtime.block_on(async {
            for _ in 0..600 {
                if done.load(Ordering::SeqCst) == works.len() {
                    return true;
                }
                tokio::time::sleep(Duration::from_millis(100)).await;
            }
            false
        });
        if !ended {
            // Threads that wait for each other would keep the runtime from ending too.
            eprintln!("only {} of {} came to their end", done.load(Ordering::SeqCst), works.len());
            std::process::exit(1);
        }
    });
}

// ── subagents and the plugins of their chat ─────────────────────────────────────────────────────

const HELPERS: usize = 8;

/// A plugin with enough skills that the folder of a session takes a moment to make.
fn many_skills(folder: &Path) {
    let write = |path: String, text: String| {
        let file = folder.join(path);
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(file, text).unwrap();
    };
    write(".claude-plugin/plugin.json".into(), r#"{"name":"crew-tools","version":"1.0.0","description":"Tools."}"#.into());
    for at in 0..40 {
        write(format!("skills/skill-{at:02}/SKILL.md"), format!("---\nname: skill-{at:02}\ndescription: Skill {at}\n---\nBody {at}.\n"));
        write(format!("skills/skill-{at:02}/notes/paper.txt"), "Notes.\n".repeat(200));
    }
    write("commands/review.md".into(), "---\ndescription: Review\n---\nReview $ARGUMENTS.\n".into());
    write("hooks/hooks.json".into(), r#"{"hooks":{"PreToolUse":[{"hooks":[{"type":"command","command":"true"}]}]}}"#.into());
}

/// Whether what a session was given holds the plugin: every skill in its folder now, and its hook.
fn has_the_plugin(spec: &Value) -> Result<(), String> {
    let folders = spec["plugins"].as_array().cloned().unwrap_or_default();
    let [folder] = folders.as_slice() else { return Err(format!("{} plugin folders", folders.len())) };
    let folder = Path::new(folder.as_str().unwrap_or_default());
    let missing = (0..40).filter(|at| !folder.join(format!("skills/skill-{at:02}/SKILL.md")).is_file()).count();
    if missing > 0 {
        return Err(format!("{missing} skills are missing from {}", folder.display()));
    }
    if spec["pluginHooks"].as_array().is_none_or(|hooks| !hooks.iter().any(|hook| hook == "onPreToolUse")) {
        return Err("the plugin's hook is missing".into());
    }
    Ok(())
}

/// Done once before the subagents are asked for.
type First = Box<dyn FnOnce() + Send>;

/// A stand-in harness for a bot that hands its work to eight subagents at once.
#[derive(Clone, Default)]
struct Delegates {
    peer: Arc<std::sync::OnceLock<Peer>>,
    /// What each session was opened with.
    opened: Arc<std::sync::Mutex<std::collections::HashMap<String, Value>>>,
    answers: Arc<std::sync::Mutex<Vec<String>>>,
    wrong: Arc<std::sync::Mutex<Vec<String>>>,
    first: Arc<std::sync::Mutex<Option<First>>>,
}

impl Handler for Delegates {
    fn request(&self, asked: Incoming, _cancel: CancellationToken) -> bk_ipc::BoxFuture<Result<Box<serde_json::value::RawValue>, RpcError>> {
        let me = self.clone();
        Box::pin(async move {
            let params: Value = asked.parse()?;
            match asked.method.as_str() {
                session::OPEN => {
                    let spec = params["spec"].clone();
                    me.opened.lock().unwrap().insert(spec["sessionId"].as_str().unwrap_or_default().to_owned(), spec);
                    reply(&json!({"resumed": false, "harness": "botkins", "model": {}}))
                }
                session::SEND => {
                    let session = params["sessionId"].as_str().unwrap_or_default().to_owned();
                    let prompt = params["message"]["prompt"].as_str().unwrap_or_default().to_owned();
                    let spec = me.opened.lock().unwrap().get(&session).cloned().unwrap_or_default();
                    if prompt.contains("Task:\nHELPER") {
                        // Read while its brothers and sisters are being started.
                        for _ in 0..5 {
                            if let Err(what) = has_the_plugin(&spec) {
                                me.wrong.lock().unwrap().push(what);
                            }
                            tokio::time::sleep(Duration::from_millis(2)).await;
                        }
                        return reply(&json!({"text": "Looked."}));
                    }
                    // (A helper is given no commands: the bot's own session has the plugin's.)
                    if spec["pluginCommands"].as_array().is_none_or(|commands| !commands.iter().any(|command| command["name"] == "review")) {
                        me.wrong.lock().unwrap().push("the plugin's command is missing".into());
                    }
                    if let Some(first) = me.first.lock().unwrap().take() {
                        first();
                    }
                    let tasks: Vec<Value> = (0..HELPERS).map(|at| json!({"task": format!("HELPER {at}"), "label": format!("Helper {at}")})).collect();
                    let used = json!({"sessionId": session, "callId": "delegate", "name": "subagent_run", "args": {"tasks": tasks, "async": false}});
                    let answer: Value = me.peer.get().unwrap().request(ask::TOOL, &used).await?;
                    me.answers.lock().unwrap().push(answer["content"][0]["text"].as_str().unwrap_or_default().to_owned());
                    reply(&json!({"text": "Done."}))
                }
                _ => reply(&Value::Null),
            }
        })
    }

    fn event(&self, _: Incoming) -> bk_ipc::BoxFuture<()> {
        Box::pin(async {})
    }
}

/// A host with a bot that has the plugin, its chat, and the stand-in that delegates.
async fn delegating(dir: &Path) -> (Assembly, String, Delegates) {
    let host = host(dir);
    add_bot(&host.ws, "pip");
    let chat = {
        let mut state = host.ws.write();
        state.settings_mut()["providers"] = json!({"openrouter": {"enabled": true}});
        state.settings_mut()["model"] = scripted();
        state.settings_mut()["aiSharing"] = json!("allow");
        let made = bk_core::rules::new_main_chat("pip", "owner");
        let id = made.id.clone();
        state.add_chat(made);
        id
    };
    let source = dir.parent().unwrap().join("crew-tools");
    many_skills(&source);
    call(&host.ws, "plugins.addFolder", vec![json!(source), json!({"bots": "all"})]).await;
    let harness = Delegates::default();
    with_delegates(&host, harness.clone());
    (host, chat, harness)
}

fn with_delegates(host: &Assembly, harness: Delegates) {
    let (ours, theirs) = tokio::io::duplex(1 << 20);
    let (read, write) = tokio::io::split(ours);
    let from = FromHarness::new(Arc::downgrade(&host.ws), Arc::downgrade(&host.engine), host.care.disk.clone(), host.harness.clone(), host.plans.copilot());
    let peer = Peer::connect(read, write, from, Options::default());
    let serves = Serves { ws: Arc::downgrade(&host.ws), plans: host.plans.clone(), scrubbing: host.scrubbing.clone(), link: host.harness.clone() };
    tokio::spawn(serves.serve(peer, 1));
    let (read, write) = tokio::io::split(theirs);
    let held = harness.peer.clone();
    let _ = held.set(Peer::connect(read, write, harness, Options::default()));
}

/// Sends a message as the person does and waits until its run is over.
async fn delegate(host: &Assembly, chat: &str, text: &str) -> bk_state::Run {
    call(&host.ws, "send", vec![json!(chat), json!(text)]).await;
    let found = || host.ws.read().runs().iter().find(|run| run.title.as_deref().is_some_and(|held| held.contains(text))).cloned();
    for _ in 0..3000 {
        if found().is_some_and(|run| run.status != "Working") {
            break;
        }
        tokio::time::sleep(Duration::from_millis(10)).await;
    }
    found().expect("the run")
}

// A bot that started three subagents at once saw two of them fail within 50 ms: each made the chat's plugin folder again.
#[test]
fn subagents_that_start_together_each_get_their_plugins() {
    alone("subagents_that_start_together_each_get_their_plugins", |dir| {
        tokio::runtime::Builder::new_multi_thread().worker_threads(HELPERS).enable_all().build().unwrap().block_on(async {
            let (host, chat, harness) = delegating(dir).await;
            for round in 0..6 {
                let run = delegate(&host, &chat, &format!("Round {round}.")).await;
                assert_eq!(run.status, "Completed", "{run:?}");
                let answer = harness.answers.lock().unwrap().last().cloned().expect("an answer");
                let told: Value = serde_json::from_str(&answer).unwrap_or_else(|_| panic!("{answer}"));
                let done = told["results"].as_array().map_or(0, |all| all.iter().filter(|one| one["status"] == "Done").count());
                assert_eq!(done, HELPERS, "round {round}: {answer}");
                assert_eq!(*harness.wrong.lock().unwrap(), Vec::<String>::new(), "round {round}");
            }
            // Every session of the chat was given the same folder.
            let folders: std::collections::HashSet<String> = harness.opened.lock().unwrap().values().map(|spec| spec["plugins"].to_string()).collect();
            assert_eq!(folders.len(), 1, "{folders:?}");
        });
    });
}

// A subagent that can't start because of this computer: the person reads the plain sentence, the bot is told why.
#[test]
fn a_bot_is_told_why_its_subagent_could_not_start() {
    alone("a_bot_is_told_why_its_subagent_could_not_start", |dir| {
        runtime().block_on(async {
            let (host, chat, harness) = delegating(dir).await;
            // After the bot's own session opened, something that is no folder is where the chat's plugin folders go.
            let folders = dir.join(".botkins-plugin-runtime").join(&chat);
            let at = folders.clone();
            *harness.first.lock().unwrap() = Some(Box::new(move || {
                std::fs::remove_dir_all(&at).expect("the chat's plugin folders");
                std::fs::write(&at, "in the way").expect("a file");
            }));
            let run = delegate(&host, &chat, "Look around.").await;
            assert_eq!(run.status, "Completed", "{run:?}");
            let answer = harness.answers.lock().unwrap().last().cloned().expect("an answer");
            let told: Value = serde_json::from_str(&answer).unwrap_or_else(|_| panic!("{answer}"));
            let first = &told["results"][0];
            assert_eq!(first["status"], "Failed", "{answer}");
            let error = first["error"].as_str().unwrap_or_default();
            assert!(error.starts_with("That didn't work on your computer. Could not create "), "{error}");
            // The folders of this computer are not in it.
            assert!(error.contains("<path removed>") && !error.contains(&*dir.to_string_lossy()), "{error}");
            // What the person's screen keeps of it is the plain sentence.
            let kept = run.extra["agents"][0]["detail"].as_str().unwrap_or_default().to_owned();
            assert_eq!(kept, "That didn't work on your computer.", "{:?}", run.extra["agents"][0]);
        });
    });
}

/// The apps' Not now on a card of a flow that waits for it: the flow goes its rejected way, or stops when it has none. The card
/// stays closed after a restart, and the bot hears of it with its next turn.
#[test]
fn a_closed_card_ends_the_flow_that_waits_for_it() {
    alone("a_closed_card_ends_the_flow_that_waits_for_it", |dir| {
        runtime().block_on(async {
            let first = host(dir);
            add_bot(&first.ws, "pip");
            let made = call(&first.ws, "createChat", vec![json!("pip")]).await;
            let chat = made.as_str().or_else(|| made["id"].as_str()).unwrap().to_owned();
            let told =
                json!({"id": "n", "kind": "output", "label": "Tell", "config": {"destination": "notification", "title": "Kept", "template": "Not sent"}});
            let start = json!({"id": "t", "kind": "trigger", "triggerKind": "manual", "label": "Start", "config": {}});
            let gate = json!({"id": "p", "kind": "approval", "label": "Send it?", "config": {"message": "Send it?"}});
            let (to_gate, no) = (json!({"id": "a", "from": "t", "to": "p"}), json!({"id": "b", "from": "p", "to": "n", "branch": "rejected"}));
            let mut runs = Vec::new();
            for (name, nodes, edges) in [("stops", json!([start, gate]), json!([to_gate])), ("goes", json!([start, gate, told]), json!([to_gate, no]))] {
                let flow = call(&first.ws, "workflowCreate", vec![json!({"name": name, "description": "", "nodes": nodes, "edges": edges})]).await;
                let run = call(&first.ws, "workflowRun", vec![flow["id"].clone(), json!({})]).await;
                let id = run["id"].as_str().unwrap().to_owned();
                let status = |ws: &Arc<Workspace>| ws.read().doc(bk_state::Docs::WorkflowRuns, &id).unwrap()["status"].as_str().unwrap().to_owned();
                assert!(soon(|| status(&first.ws) == "waiting_approval").await, "{name}: {}", status(&first.ws));
                let mut message = Message { role: "assistant".into(), text: Some("May I send it?".into()), time: Some(6), ..Message::default() };
                message.extra.insert(
                    "a2uiSurfaces".into(),
                    json!([{"surfaceId": name, "version": "1.0", "ownerBotId": "pip", "createdAt": 5, "updatedAt": 5, "dataModel": {},
                        "workflow": {"workflowId": flow["id"], "runId": id, "onAction": "resume"},
                        "components": [{"id": "root", "component": "ApprovalCard", "title": "Send it?", "approveAction": {"event": {"name": "approve"}}}]}]),
                );
                first.ws.write().chat_mut(&chat).unwrap().messages.push(message);
                let press = json!({"surfaceId": name, "sourceComponentId": bk_cards::dismiss::CONTROL, "name": "dismiss"});
                call(&first.ws, "chat.a2uiAction", vec![json!(chat), press]).await;
                assert!(soon(|| !["waiting_approval", "running"].contains(&status(&first.ws).as_str())).await, "{name} waits forever");
                runs.push((id.clone(), status(&first.ws)));
            }
            assert_eq!(runs.iter().map(|(_, status)| status.as_str()).collect::<Vec<_>>(), ["cancelled", "completed"]);
            assert_eq!(first.ws.read().doc(bk_state::Docs::WorkflowRuns, &runs[1].0).unwrap()["steps"]["n"]["status"], "completed", "the rejected way");
            first.stop().await.unwrap();

            let again = host(dir);
            let state = again.ws.read();
            for message in state.chat(&chat).unwrap().messages.iter() {
                assert_eq!(message.extra["a2uiSurfaces"][0]["state"], "dismissed");
            }
            drop(state);
            let said = bk_cards::dismiss::told(&again.ws, "pip", &chat);
            assert_eq!(said.matches("\"declined\"").count(), 2, "{said}");
        });
    });
}

/// Exercise the assembled host's owner call, turn event, actual imsg subprocess protocol and
/// audit. The executable is pinned to this test's empty home, even on Macs with imsg installed.
#[cfg(unix)]
#[test]
fn imessage_reconciles_a_lost_bridge_ack_without_resending() {
    use bk_channels::{
        adapter::Adapter,
        adapters::imessage::{IMessage, Options as MessageOptions},
        imsg::{Imsg, Run as Exit, System},
    };
    use std::os::unix::fs::PermissionsExt as _;

    struct Fixture(String);
    impl Imsg for Fixture {
        fn find(&self) -> Option<String> {
            Some(self.0.clone())
        }
        fn launch(&self, file: &str, args: Vec<String>, timeout: Duration) -> BoxFuture<Exit> {
            System.launch(file, args, timeout)
        }
    }

    alone("imessage_reconciles_a_lost_bridge_ack_without_resending", |dir| {
        runtime().block_on(async {
            let file = dir.join("fixture");
            std::fs::write(&file, r#"#!/bin/sh
dir=${0%/*}
case "$1" in
  status) echo '{"sip":"disabled","advanced_features":true,"selectors":{"sendMessage":true,"clientMessageGuidReservation":true},"rpc_methods":["send.tracked","message.send_status"]}' ;;
  watch) exec /bin/sleep 60 ;;
  rpc)
    IFS= read -r line
    case "$line" in
      *'"method":"send.tracked"'*'"chat_id":42'*'"transport":"bridge"'*)
        attempt=${line#*\"attempt_id\":\"}
        echo "${attempt%%\"*}" >> "$dir/attempts"
        # The helper accepted the message. Its reply never arrives, and both pipes stay open.
        exec /bin/sleep 60 ;;
      *'"method":"message.send_status"'*)
        IFS= read -r guid < "$dir/attempts"
        case "$line" in *"\"guid\":\"$guid\""*) ;; *) exit 1 ;; esac
        if test -f "$dir/pending"; then state=delivered; else state=pending; echo pending > "$dir/pending"; fi
        echo "$state" >> "$dir/checks"
        for frame in 1 2; do
          printf '{"jsonrpc":"2.0","id":1,"result":{"ok":true,"guid":"%s","send_state":"%s"}}\n' "$guid" "$state"
        done ;;
      *) exit 1 ;;
    esac ;;
  *) echo unexpected >> "$dir/attempts"; exit 1 ;;
esac
"#).unwrap();
            std::fs::set_permissions(&file, std::fs::Permissions::from_mode(0o700)).unwrap();
            let host = host(dir);
            add_bot(&host.ws, "pip");
            let fake = Arc::new(Fixture(file.to_string_lossy().into_owned()));
            host.channels.register_adapter("imessage", Arc::new(move |_, node| {
                let options = MessageOptions { send_timeout_ms: 500, ..MessageOptions::with(fake.clone()) };
                Arc::new(IMessage::new(options, node)) as Arc<dyn Adapter>
            }));
            host.start().await;
            let channel = call(&host.ws, "channelAdd", vec![json!({"kind":"imessage","botId":"pip"})]).await;
            let id = channel.at("id").clone();
            let mut chat = Chat { id: "scratch".into(), bot_id: "pip".into(), ..Chat::default() };
            chat.extra.insert("channel".into(), json!({"connectionId":id, "conversationId":"42"}));
            chat.messages.push(Message { role:"assistant".into(), text: Some("synthetic".into()), run_id: Some("reply".into()), ..Message::default() });
            {
                let mut state = host.ws.write();
                state.add_chat(chat);
                state.add_run(Run { id: "reply".into(), chat_id:"scratch".into(), status:"Completed".into(), ..Run::default() });
            }
            for _ in 0..2 {
                host.ws.tell(Event::Turn { chat:"scratch".into(), run:"reply".into() });
            }
            assert!(soon(|| host.channels.logs(&host.ws, &id, &Value::Null).unwrap()[0].text("decision").is_some()).await);
            let audit = call(&host.ws, "channelLogs", vec![id.clone()]).await;
            let checks = std::fs::read_to_string(dir.join("checks")).unwrap_or_default();
            eprintln!("synthetic host: duplicate Turn, missing ack, status reads {checks:?}, audit {audit}");
            assert_eq!(audit[0].text("decision"), Some("reply_sent"));
            assert_eq!(audit[0].text("reason"), Some("delivered"));
            assert_eq!(checks, "pending\ndelivered\n");
            assert!(bk_base::is_uuid(std::fs::read_to_string(dir.join("attempts")).unwrap().trim()));
            call(&host.ws, "channelRemove", vec![id]).await;
            host.stop().await.unwrap();
        });
    });
}

#[test]
fn local_device_enrolls_only_the_selected_pairing_from_the_main_window() {
    use bk_host::{assemble::LinkSetting, hub::Hub};
    use bk_proto::role::Role;
    use bk_rt::{Paths, RoleContext};

    struct Desktop;
    impl bk_core::Host for Desktop {
        fn kind(&self) -> &'static str {
            "desktop"
        }
        fn headless(&self) -> bool {
            false
        }
    }

    struct Edge(Arc<bk_gate::Gate>);
    impl bk_host::hub::Serves for Edge {
        fn handler(&self, number: u64) -> Arc<dyn Handler> {
            Arc::new(bk_gate::edge::FromEdge::new(&self.0, number))
        }
        fn arrived(&self, peer: Peer, number: u64) -> bk_ipc::BoxFuture<()> {
            let edge = self.0.edge.clone();
            Box::pin(async move { edge.serve(peer, number).await })
        }
    }

    alone("local_device_enrolls_only_the_selected_pairing_from_the_main_window", |dir| {
        runtime().block_on(async {
            let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();
            let link = LinkSetting { bind: Some("127.0.0.1".into()), port: Some(port), announce: Some(false), ..Default::default() };
            let remote = assemble(&dir.join("remote"), Setting { link, ..setting() }).unwrap();
            add_bot(&remote.ws, "pip");
            let chat = bk_core::rules::new_main_chat("pip", "owner");
            let chat_id = chat.id.clone();
            remote.ws.write().add_chat(chat);
            add_bot(&remote.ws, "nova");
            let other = bk_core::rules::new_main_chat("nova", "owner");
            let other_id = other.id.clone();
            remote.ws.write().add_chat(other);
            let close = CancellationToken::new();
            let paths = Paths::new(dir);
            paths.ensure().unwrap();
            let boot = "test-local";
            let hub = Hub::new(boot, "0.0.0", dir);
            let gate = &remote.linked.gate;
            hub.serve(Role::Link, Arc::new(Edge(gate.clone())));
            hub.open();
            tokio::spawn(hub.listen(bk_rt::hub::listen(&bk_rt::hub::address(&paths, boot)).unwrap(), close.clone()));
            tokio::spawn(gate.clone().keep(close.clone()));
            tokio::spawn(remote.linked.sync.clone().run());
            tokio::spawn(bk_edge::run(RoleContext { paths, boot: boot.into() }, close.clone()));
            assert!(soon(|| gate.edge.is_here()).await);
            remote.linked.host.set_enabled(true).await.unwrap();
            assert!(soon(|| gate.edge.listens().is_some_and(|on| on.bind.as_deref() == Some("127.0.0.1") && on.port == port)).await);
            let pairing = remote.linked.host.edge().start_pairing(None).await.unwrap();
            let desktop = assemble(&dir.join("desktop"), Setting { host: Arc::new(Desktop), ..setting() }).unwrap();
            let fleet = &desktop.linked.fleet;
            let paired = fleet
                .pair(&bk_fleet::PairInput { address: Some(format!("127.0.0.1:{port}")), code: pairing.text("code").map(String::from), ..Default::default() })
                .await
                .unwrap();
            fleet.use_host(paired.text("id")).unwrap();
            assert!(soon(|| fleet.in_use().unwrap().is_some_and(|row| row.text("state") == Some("online"))).await);
            assert!(fleet.in_use().unwrap().unwrap().texts("capabilities").contains(&"device-enrollment-v1"));
            let selection = fleet.selection();
            let request = |window, op: &str, selection| {
                desktop.windows.windows.call(
                    window,
                    "localDevice",
                    vec![json!({
                        "hostId":paired.at("id"), "selection":selection, "op":op
                    })],
                    &close,
                )
            };
            assert!(request("quick", "enroll", selection).await.is_err());
            assert!(request("main", "enroll", selection + 1).await.is_err());
            for (op, enrolled) in [("status", false), ("enroll", true), ("status", true), ("disconnect", false)] {
                let state = request("main", op, selection).await.unwrap().into_json();
                assert_eq!(state["allowed"], true, "{state}");
                assert_eq!(state["enrolled"], enrolled);
                assert_eq!(state["sharing"], false);
                if op == "enroll" {
                    assert_eq!(state["grants"], json!([]));
                    assert_eq!(state["eligibleBots"], json!(["nova", "pip"]));
                    // Exercise the session-bound device request through the real loopback
                    // link. Only the temporary pairing claims macOS. Nobody opens EventKit.
                    let id = remote.linked.host.store.read(|data| data.devices[0].text("id").unwrap().to_owned());
                    remote
                        .linked
                        .host
                        .store
                        .change_device(&id, |d| {
                            d.insert("platform".into(), json!("darwin"));
                        })
                        .unwrap();
                    let grant = bk_base::uuid();
                    let register = |bot: &str| fleet.call("link.device.sources", vec![json!({"desktopCalendar":{"id":grant,"bots":[bot]}})]);
                    assert!(register("missing").await.is_err());
                    let offered = register("pip").await.unwrap().into_json();
                    assert_eq!(offered.at("desktopGrant"), &grant);
                    let device = remote.linked.extras.device.clone();
                    let context = bk_linkextras::DeviceCall {
                        person: "owner".into(),
                        bot_id: Some("pip".into()),
                        chat_id: Some(chat_id.clone()),
                        attended: true,
                        ..Default::default()
                    };
                    let args = json!({"title":"Sample","start":"2030-05-01T16:00:00Z","end":"2030-05-01T17:00:00Z","deviceId":id});
                    let wrong_chat = bk_linkextras::DeviceCall { chat_id: Some(other_id.clone()), ..context.clone() };
                    let call = device.call("phone_calendar_create_event", &args, wrong_chat);
                    assert!(tokio::time::timeout(std::time::Duration::from_secs(1), call).await.unwrap().is_err());
                    let pending = tokio::spawn(async move { device.call("phone_calendar_create_event", &args, context).await });
                    let bound = fleet.bind().unwrap();
                    let asks = || bound.device_context(Some(&grant)).unwrap().requests;
                    assert!(soon(|| !asks().is_empty() || pending.is_finished()).await);
                    let ask = asks().pop().expect("the selected desktop alone receives its event");
                    let review = fleet.call("link.device.answer", vec![ask["id"].clone(), json!({"review":grant})]).await.unwrap().into_json();
                    assert_eq!(review["args"], ask["args"]);
                    assert_eq!(review["botId"], "pip");
                    fleet.call("link.device.answer", vec![ask["id"].clone(), json!({"desktopGrant":grant,"ok":false})]).await.unwrap();
                    assert!(pending.await.unwrap().is_err());
                    assert_eq!(state["nextStep"], "aiSharing");
                    assert_eq!(state["routeReady"], false);
                    let no_consent = json!({"hostId": paired.at("id"), "selection":selection, "op":"enablePhone", "revision":state.at("revision")});
                    assert!(desktop.windows.windows.call("main", "localDevice", vec![no_consent], &close).await.is_err());
                    assert!(!desktop.linked.host.enabled());
                    let probe = fleet.call("link.device.enrollment", vec![json!("route"), json!("b".repeat(64))]).await.unwrap().into_json();
                    assert_eq!(probe, json!({"route":"profile"}));
                    let remote_ai = remote.ws.read().settings().at("aiSharing").clone();
                    desktop.windows.windows.call("main", "setPreferences", vec![json!({"aiSharing":"allow"})], &close).await.unwrap();
                    assert_eq!(remote.ws.read().settings().at("aiSharing"), &remote_ai);
                    let checked = request("main", "status", selection).await.unwrap().into_json();
                    assert_eq!(checked["nextStep"], "profile");
                    assert!(!desktop.linked.host.enabled());
                    let share = json!({"hostId":paired.at("id"),"selection":selection,"op":"share","botId":"pip",
                        "scopes":["screen"],"revision":state.at("revision")});
                    assert!(desktop.windows.windows.call("main", "localDevice", vec![share], &close).await.is_err());
                }
            }
            assert!(fleet.bind().unwrap().sharing_with("pip"));
            assert!(remote.linked.extras.device.tools(Some("pip"), "owner").is_empty());
            close.cancel();
        });
    });
}
