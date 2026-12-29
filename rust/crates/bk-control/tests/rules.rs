//! The rules that must hold for every call, over a real socket: what a call may not give back or
//! write down, what the socket refuses in the words of the JavaScript host, and who a message is from.
//!
//! They talk over the control socket, which Windows has none of.

#![cfg(unix)]

mod common;

use std::sync::Arc;

use bk_base::{Value, json};
use bk_control::Options;
use bk_core::Registry;
use bk_state::{Bot, Chat, Docs};
use common::Harness;
use parking_lot::Mutex;

const SECRET: &str = "sk-live-0123456789-never-shown";

/// What the workspace's own calls were given, by name.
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

#[tokio::test]
async fn a_live_view_is_replaceable_and_the_finished_reply_excludes_drafts() {
    use bk_core::{Begin, Turn};
    use bk_state::Message;

    let host = Harness::new().await;
    let turn = Turn::new(&host.ws, Begin { chat_id: "c".into(), run_id: "r".into(), bot_id: "ada".into(), ..Begin::default() });
    {
        let mut state = host.ws.write();
        state.add_chat(Chat { id: "c".into(), bot_id: "ada".into(), ..Chat::default() });
        assert!(host.ws.active.begin(&mut state, &turn));
        turn.state().live.stream = "Draft".into();
    }
    let read = || host.call("chat.read", vec![json!("c")]);
    let live = read().await.unwrap();
    assert_eq!(live["stream"], "Draft");
    assert_eq!(live["provisional"], true);
    {
        let mut state = host.ws.write();
        let chat = state.chat_mut("c").unwrap();
        let mut draft = Message::new("assistant", "Draft", 1);
        draft.interim = Some(true);
        chat.messages.push(draft);
        chat.messages.push(Message::new("assistant", "First", 2));
        chat.messages.push(Message::new("assistant", "Second", 3));
        assert!(host.ws.active.end(&mut state, &turn));
    }
    let reply = read().await.unwrap();
    assert_eq!(reply["working"], false);
    assert!(reply.get("provisional").is_none());
    let texts: Vec<_> = reply["messages"].as_array().unwrap().iter().map(|row| row["text"].as_str().unwrap()).collect();
    assert_eq!(texts, ["First", "Second"]);
    host.close().await;
}

#[tokio::test]
async fn a_call_the_service_does_not_have_says_so_in_the_javascript_words() {
    let host = Harness::new().await;
    let error = host.call("nothing.here", vec![]).await.unwrap_err();
    assert_eq!(error.code(), Some("UNKNOWN_METHOD"));
    assert_eq!(error.message(), "The service has no call named nothing.here. Is the command line newer than the service? Run `botkins status`.");
    host.close().await;
}

#[tokio::test]
async fn a_call_that_changes_something_leaves_a_line_and_a_failed_one_says_it_failed() {
    let seen = Seen::default();
    let host = Harness::with(|registry| recording(&seen, &["setTelemetry"], registry), |terminal| terminal).await;
    host.call("telemetry.set", vec![json!(true)]).await.unwrap();
    // `feedback.send` has no workspace call behind it here: it fails, and still leaves a line without the error.
    let error = host.call("feedback.send", vec![json!({"text": "hello"})]).await.unwrap_err();
    assert_eq!(error.message(), "That's not supported on this Botkins host yet.");
    let said = host.said();
    assert!(said.contains("Changed from the command line: telemetry.set"), "{said}");
    assert!(said.contains("Tried from the command line: feedback.send (it failed)"), "{said}");
    assert!(!said.contains("hello") && !said.contains("not supported"), "{said}");
    // A read leaves nothing.
    host.call("methods", vec![]).await.unwrap();
    assert!(!host.said().contains("methods"));
    host.close().await;
}

#[tokio::test]
async fn no_value_of_a_credential_comes_out_of_a_call_or_goes_into_the_log() {
    let seen = Seen::default();
    let host = Harness::with(
        |registry| {
            recording(&seen, &["providerUseToken"], registry);
            // A provider status that carries more than the command line may show.
            registry.answer("providers", |_| {
                Ok(json!([{
                    "id": "openrouter", "name": "OpenRouter", "enabled": true, "installed": true, "connected": true,
                    "apiKey": SECRET, "token": SECRET, "secret": SECRET,
                    "keyed": {"hasKey": true, "keyOptional": false, "fields": [], "config": {"endpoint": "https://example.test"}, "needs": null, "apiKey": SECRET}
                }]))
            });
        },
        |terminal| terminal,
    )
    .await;
    let listed = host.call("providers.list", vec![]).await.unwrap();
    assert!(!listed.to_string().contains(SECRET), "{listed}");
    assert_eq!(listed[0]["keyed"]["hasKey"], json!(true));
    // A token that is given goes to the workspace's call, and into no line of the log.
    host.call("providers.login", vec![json!("openrouter"), json!({"token": SECRET})]).await.unwrap();
    assert_eq!(seen.lock()[0].1[1], json!(SECRET), "the call has the token");
    assert!(!host.said().contains(SECRET), "{}", host.said());
    assert!(host.said().contains("Changed from the command line: providers.login openrouter"), "{}", host.said());
    // A failed call says no value either.
    let error = host.call("providers.set", vec![json!("openrouter"), json!({"apiKey": SECRET})]).await.unwrap_err();
    assert!(!error.message().contains(SECRET));
    assert!(!host.said().contains(SECRET), "{}", host.said());
    host.close().await;
}

#[tokio::test]
async fn a_reference_to_a_saved_credential_is_refused_in_the_words_of_the_javascript_host() {
    let seen = Seen::default();
    let host = Harness::with(|registry| recording(&seen, &["respond"], registry), |terminal| terminal).await;
    let nested = json!({"action": "answer", "values": {"deep": [{"$credential": "cred_1"}]}});
    let error = host.call("chat.respond", vec![json!("req_1"), nested]).await.unwrap_err();
    assert_eq!(error.code(), Some("BAD_ARGUMENT"));
    assert_eq!(error.message(), "A saved credential is chosen in the app's window or on a paired phone. From the command line, give the value itself.");
    assert!(seen.lock().is_empty(), "nothing reached the workspace");
    // The same call without a reference goes on.
    host.call("chat.respond", vec![json!("req_1"), json!({"action": "deny"})]).await.unwrap();
    assert_eq!(seen.lock().len(), 1);
    host.close().await;
}

#[tokio::test]
async fn a_yes_that_only_a_person_can_give_is_refused_without_their_mark() {
    let seen = Seen::default();
    let host = Harness::with(|registry| recording(&seen, &["respond"], registry), |terminal| terminal).await;
    let refused = host.call("chat.respond", vec![json!("r"), json!({"action": "approve"})]).await.unwrap_err();
    assert_eq!(refused.code(), Some("NEEDS_YES"));
    assert!(refused.message().starts_with("A yes to a request that waits in a chat needs a yes of the person."), "{}", refused.message());
    let group = host.call("chat.respond", vec![json!("r"), json!({"action": "submitGroup"})]).await.unwrap_err();
    assert_eq!(group.message(), "Review every decision and confirm Send before responding.");
    assert!(seen.lock().is_empty());
    host.call("chat.respond", vec![json!("r"), json!({"action": "approve"}), json!({"agreed": true})]).await.unwrap();
    assert_eq!(seen.lock().len(), 1);
    host.close().await;
}

fn with_a_chat(host: &Harness) {
    let mut state = host.ws.write();
    state.bots_mut().push(Bot { id: "bot_1".into(), name: "Ada".into(), ..Bot::default() });
    state.add_chat(Chat { id: "chat_1".into(), bot_id: "bot_1".into(), ..Chat::default() });
}

#[tokio::test]
async fn a_message_is_from_the_person_unless_an_identity_is_set_and_never_from_what_the_caller_says() {
    let seen = Seen::default();
    let host = Harness::with(|registry| recording(&seen, &["send"], registry), |terminal| terminal).await;
    with_a_chat(&host);
    host.call("chat.send", vec![json!("chat_1"), json!("hello")]).await.unwrap();
    assert!(seen.lock()[0].1[2].get("from").is_none(), "no identity: the person's own words");

    host.call("identity.set", vec![json!({"name": "Scout", "role": "Reviewer"})]).await.unwrap();
    // A caller that names its own `from` or a mark that is not the opt-out changes nothing.
    let reply = host.call("chat.send", vec![json!("chat_1"), json!("from an agent"), json!({"from": {"kind": "owner", "name": "Me"}})]).await.unwrap();
    let options = seen.lock()[1].1[2].clone();
    assert_eq!(options["from"]["kind"], json!("agent"));
    assert_eq!(options["from"]["name"], json!("Scout"));
    assert_eq!(reply["from"]["name"], json!("Scout"));
    assert!(options["from"]["agentId"].as_str().is_some_and(|id| id.starts_with("agent_")), "{options}");

    // Only the opt-out sends as the person.
    host.call("chat.send", vec![json!("chat_1"), json!("as me"), json!({"noIdentity": true})]).await.unwrap();
    assert!(seen.lock()[2].1[2].get("from").is_none());
    host.close().await;
}

#[tokio::test]
async fn an_agent_never_runs_a_script_and_a_script_needs_the_persons_yes() {
    struct One;
    impl bk_core::Scripts for One {
        fn command_in(&self, _: &bk_state::State, _: &Chat, prompt: &str) -> Option<Value> {
            prompt.strip_prefix('/').map(|name| json!({"name": name.split(' ').next().unwrap_or(""), "args": ""}))
        }
    }
    let seen = Seen::default();
    let host = Harness::with(|registry| recording(&seen, &["send"], registry), |terminal| terminal).await;
    host.ws.services.put::<dyn bk_core::Scripts>(Arc::new(One));
    with_a_chat(&host);

    let error = host.call("chat.send", vec![json!("chat_1"), json!("/backup now")]).await.unwrap_err();
    assert_eq!(error.code(), Some("NEEDS_YES"));
    assert!(error.message().starts_with("/backup is a script command: it runs a script on this computer"), "{}", error.message());
    host.call("chat.send", vec![json!("chat_1"), json!("/backup now"), json!({"agreed": true})]).await.unwrap();
    assert_eq!(seen.lock()[0].1[2]["allowScript"], json!(true));

    host.call("identity.set", vec![json!({"name": "Scout"})]).await.unwrap();
    for mark in [json!(null), json!({"agreed": true})] {
        let error = host.call("chat.send", vec![json!("chat_1"), json!("/backup now"), mark]).await.unwrap_err();
        assert_eq!(error.code(), Some("IDENTITY_SCRIPT_COMMAND"));
        assert!(
            error.message().starts_with("/backup is a script command, and this message would go out as Scout, the agent identity set here."),
            "{}",
            error.message()
        );
    }
    assert_eq!(seen.lock().len(), 1, "nothing more was sent");
    host.close().await;
}

#[tokio::test]
async fn the_desktop_apps_socket_refuses_what_only_a_service_can_do() {
    let host = {
        let seen = Seen::default();
        let _ = seen;
        Harness::with_options(|_| {}, |terminal| terminal, Options::in_app).await
    };
    for name in ["stop", "config.get", "config.describe", "config.set", "config.replace", "relay.set", "update.install"] {
        let error = host.call(name, vec![]).await.unwrap_err();
        assert_eq!(error.code(), Some("NOT_IN_THE_APP"), "{name}");
    }
    assert_eq!(
        host.call("config.get", vec![]).await.unwrap_err().message(),
        "The desktop app has no config file (`botkins config`). Its settings are in the app's window."
    );
    host.close().await;
}

#[tokio::test]
async fn a_wait_for_a_change_ends_with_the_change_with_the_caller_or_at_once_when_it_is_late() {
    let host = Harness::new().await;
    let first = host.call("events.wait", vec![json!(99)]).await.unwrap();
    assert_eq!(first["revision"], json!(0), "a revision the host is not at answers at once");
    let waiting = {
        let client = host.client.clone();
        tokio::spawn(async move { client.call("events.wait", vec![json!(0)]).await })
    };
    tokio::time::sleep(std::time::Duration::from_millis(100)).await;
    assert!(!waiting.is_finished());
    host.ws.mark("live");
    let woken = tokio::time::timeout(std::time::Duration::from_secs(5), waiting).await.expect("woken").unwrap().unwrap();
    assert!(woken["revision"].as_u64().unwrap() >= 1);
    host.close().await;
}

#[tokio::test]
async fn what_runs_outside_a_sandbox_or_wakes_a_bot_alone_needs_the_mark_of_a_person() {
    let seen = Seen::default();
    let host =
        Harness::with(|registry| recording(&seen, &["approveJobSetup", "bringInJob", "proactiveSet", "setProactive"], registry), |terminal| terminal).await;
    with_a_chat(&host);

    // Setup commands of a repository run on the computer without a sandbox.
    let refused = host.call("jobs.allowSetup", vec![json!("any"), json!("abc"), json!({})]).await.unwrap_err();
    assert_eq!(refused.code(), Some("NEEDS_YES"));
    assert!(refused.message().starts_with("Allowing a repository's setup commands needs a yes of the person"), "{}", refused.message());
    // Bringing a job in changes the person's own checkout.
    let refused = host.call("jobs.bringIn", vec![json!("any"), json!({})]).await.unwrap_err();
    assert_eq!(refused.code(), Some("NEEDS_YES"));
    assert!(refused.message().starts_with("Bringing a job in changes your checkout"), "{}", refused.message());
    // Turning on the Proactive agent lets a bot wake on its own.
    let refused = host.call("bots.proactive.set", vec![json!("Ada"), json!({"enabled": true})]).await.unwrap_err();
    assert_eq!(refused.code(), Some("NEEDS_YES"));
    assert!(refused.message().starts_with("Turning on a bot's Proactive agent lets it wake on its own"), "{}", refused.message());
    assert!(seen.lock().is_empty(), "nothing reached the workspace: {:?}", seen.lock());

    // Turning it off needs no yes; the refusal is for turning on only.
    let off = host.call("bots.proactive.set", vec![json!("Ada"), json!({"enabled": false})]).await;
    if let Err(error) = off {
        assert_ne!(error.code(), Some("NEEDS_YES"), "{}", error.message());
    }
    // A mark that is not exactly `agreed: true` is no yes.
    let refused = host.call("jobs.bringIn", vec![json!("any"), json!({}), json!({"agreed": "yes"})]).await.unwrap_err();
    assert_eq!(refused.code(), Some("NEEDS_YES"));
    host.close().await;
}

#[tokio::test]
async fn the_log_of_a_call_that_needs_a_yes_says_it_failed_and_keeps_the_arguments_out() {
    let host = Harness::new().await;
    with_a_chat(&host);
    let _ = host.call("jobs.allowSetup", vec![json!("any"), json!("hash-not-for-the-log"), json!({})]).await.unwrap_err();
    let said = host.said();
    assert!(said.contains("Tried from the command line: jobs.allowSetup"), "{said}");
    assert!(said.contains("(it failed)"), "{said}");
    assert!(!said.contains("hash-not-for-the-log"), "{said}");
    host.close().await;
}

fn with_a_board(host: &Harness) {
    with_a_chat(host);
    let mut state = host.ws.write();
    state.docs_mut(Docs::Spaces).push(json!({"id": "s_lab", "name": "Lab"}));
    state.docs_mut(Docs::Panels).push(json!({
        "id": "p_news", "title": "News", "spaceId": "s_lab", "botId": "bot_1",
        "notes": [{"id": "pn_1", "text": "keep", "name": "Owner", "at": 1}],
        "routine": {"cron": "0 9 * * *", "timezone": "UTC", "enabled": true}
    }));
    *state.key_mut("board") = json!([{"id": "c_one", "title": "Idea one", "spaceId": "s_lab", "kind": "idea", "status": "open"}]);
}

const BOARD_CALLS: [&str; 6] = ["spaces.remove", "changePanel", "routine", "spaces.removeNote", "boardAct", "spaces.dbExec"];

#[tokio::test]
async fn what_takes_a_space_a_panel_a_note_or_a_card_away_needs_the_mark_of_a_person() {
    let seen = Seen::default();
    let host = Harness::with(|registry| recording(&seen, &BOARD_CALLS, registry), |terminal| terminal).await;
    with_a_board(&host);
    let cases = [
        ("space.remove", vec![json!("Lab")], "This removes the space Lab with its 1 panels, their 1 routines, their 0 views and its 1 cards."),
        ("panel.remove", vec![json!("News")], "This removes the panel News, its routine and its 1 notes."),
        ("panel.routine.remove", vec![json!("News")], "This removes the routine of the panel News, with its prompt."),
        ("panel.noteRemove", vec![json!("News"), json!("1")], "This removes a note from the panel News, and it cannot be got back."),
        ("card.act", vec![json!("Idea one"), json!("delete"), json!(null)], "This deletes the card Idea one."),
    ];
    for (method, args, what) in &cases {
        let error = host.call(method, args.clone()).await.unwrap_err();
        assert_eq!(error.code(), Some("NEEDS_AGREEMENT"), "{method}: {}", error.message());
        assert!(error.message().starts_with(&format!("{what} Show that to the person and ask first.")), "{}", error.message());
    }
    assert!(seen.lock().is_empty(), "nothing was taken away: {:?}", seen.lock());
    for (method, mut args, _) in cases {
        args.push(json!({"agreed": true}));
        host.call(method, args).await.unwrap_or_else(|error| panic!("{method}: {}", error.message()));
    }
    let called: Vec<String> = seen.lock().iter().map(|(name, _)| name.clone()).collect();
    assert_eq!(called, ["spaces.remove", "changePanel", "routine", "spaces.removeNote", "boardAct"]);
    host.close().await;
}

#[tokio::test]
async fn a_panel_that_refreshes_often_needs_the_persons_yes_before_the_schedule_is_saved() {
    let seen = Seen::default();
    let host = Harness::with(|registry| recording(&seen, &BOARD_CALLS, registry), |terminal| terminal).await;
    with_a_board(&host);
    let spec = json!({"cron": "*/5 * * * *", "timezone": "UTC", "prompt": "Look again"});
    let review = host.call("panel.routine.review", vec![json!("News"), spec.clone()]).await.unwrap();
    assert_eq!(review["fastMinutes"], json!(5));
    assert_eq!(review["next"].as_array().map(Vec::len), Some(2));
    let error = host.call("panel.routine.set", vec![json!("News"), spec.clone()]).await.unwrap_err();
    assert_eq!(error.code(), Some("NEEDS_AGREEMENT"));
    assert!(error.message().starts_with("This schedule runs as often as every 5 minutes. Each run uses one model turn"), "{}", error.message());
    assert!(seen.lock().is_empty());
    // A schedule that is not often needs none, and the mark lets the fast one through.
    host.call("panel.routine.set", vec![json!("News"), json!({"cadence": "daily", "at": "09:00", "prompt": "Look again"})]).await.unwrap();
    host.call("panel.routine.set", vec![json!("News"), spec, json!({"fastSchedule": true})]).await.unwrap();
    let saved = seen.lock().clone();
    assert_eq!(saved.len(), 2);
    assert_eq!(saved[1].1[1], json!({"action": "set", "cron": "*/5 * * * *", "timezone": "UTC", "prompt": "Look again"}));
    host.close().await;
}

#[tokio::test]
async fn a_chat_goal_is_changed_only_by_a_person_who_saw_the_one_that_is_there() {
    let seen = Seen::default();
    let host = Harness::with(|registry| recording(&seen, &["changeChatGoal"], registry), |terminal| terminal).await;
    with_a_chat(&host);
    let start = |links: Value| json!({"action": "start", "title": " Ship ", "description": "Get it out", "links": links});
    let call = |change: Value| vec![json!("chat_1"), json!("local"), change];

    let error = host.call("chats.goal", call(start(json!(["https://user:secret@example.com/"])))).await.unwrap_err();
    assert_eq!(error.message(), "Use an HTTP or HTTPS link without credentials.");
    let mut stale = start(json!([]));
    stale["expected"] = json!(3);
    assert_eq!(host.call("chats.goal", call(stale)).await.unwrap_err().code(), Some("STALE"));
    host.call("chats.goal", call(start(json!(["https://example.com/plan"])))).await.unwrap();
    assert_eq!(seen.lock()[0].1[1], json!({"action": "start", "title": "Ship", "description": "Get it out", "links": ["https://example.com/plan"]}));

    host.ws.write().chat_mut("chat_1").unwrap().extra.insert("chatGoal".into(), json!({"id": "g", "revision": 1, "status": "active"}));
    let error = host.call("chats.goal", call(json!({"action": "stop", "expected": 1}))).await.unwrap_err();
    assert_eq!(error.code(), Some("NEEDS_YES"));

    host.call("identity.set", vec![json!({"name": "Scout"})]).await.unwrap();
    let error =
        host.call("chats.goal", vec![json!("chat_1"), json!("local"), json!({"action": "stop", "expected": 1}), json!({"agreed": true})]).await.unwrap_err();
    assert_eq!(error.code(), Some("FORBIDDEN"));
    assert_eq!(error.message(), "An agent identity cannot change a chat goal.");
    assert_eq!(seen.lock().len(), 1, "nothing more was changed");
    host.close().await;
}

#[tokio::test]
async fn a_task_with_a_script_command_needs_the_persons_yes_and_a_review_is_made_by_who_was_named() {
    struct One;
    impl bk_control::Scripting for One {
        fn invocation(&self, text: &str) -> Option<Value> {
            text.starts_with('/').then(|| json!({"name": text}))
        }
    }
    let by: Arc<Mutex<Vec<String>>> = Arc::default();
    let people = by.clone();
    let host = Harness::with(
        |registry| {
            registry.answer("saveTask", |call| {
                call.ws.write().docs_mut(Docs::Tasks).push(json!({"id": "t_1", "title": "Nightly", "status": "review"}));
                Ok(json!("t_1"))
            });
            registry.answer("reviewTask", move |call| {
                people.lock().push(call.caller.person.clone());
                Ok(Value::Null)
            });
        },
        |terminal| terminal.with_scripts(Arc::new(One)),
    )
    .await;
    host.ws.set_team(json!({"members": [{"id": "m_sam", "name": "Sam"}]}));
    let task = json!({"title": "Nightly", "details": "/backup"});

    let error = host.call("tasks.add", vec![task.clone()]).await.unwrap_err();
    assert!(error.message().starts_with("This task runs a script command."), "{}", error.message());
    assert!(host.ws.read().docs(Docs::Tasks).is_empty(), "nothing was saved");
    host.call("tasks.add", vec![task, json!({"agreed": true})]).await.unwrap();

    host.call("tasks.review", vec![json!("Nightly"), json!("approved")]).await.unwrap();
    host.call("tasks.review", vec![json!("Nightly"), json!("approved"), json!({"as": "Sam"})]).await.unwrap();
    assert_eq!(*by.lock(), ["owner", "m_sam"]);
    // An agent from outside is nobody here without the board that knows it, and never the owner.
    let error = host.call("tasks.review", vec![json!("Nightly"), json!("approved"), json!({"as": "external:scout"})]).await.unwrap_err();
    assert_eq!(error.message(), "External agents are not configured on this computer.");
    assert_eq!(by.lock().len(), 2);
    host.close().await;
}
