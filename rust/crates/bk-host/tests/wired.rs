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

use bk_base::{Value, json};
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
use bk_state::Bot;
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
    let from = FromHarness::new(Arc::downgrade(&host.ws), Arc::downgrade(&host.engine), host.care.disk.clone(), host.harness.clone());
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
