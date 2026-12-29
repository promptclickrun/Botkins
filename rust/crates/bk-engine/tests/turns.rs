//! Turns, from the message to the reply, on a harness that answers from a script.

mod common;

use std::sync::Arc;

use bk_base::{Json, Value, json};
use bk_core::{Titles, Tool, Turn, Workspace};
use bk_proto::{RpcError, session::call};
use bk_state::{Chat, Run, State};
use common::{Play, Scripted, open_with, pairs, says, start};
use tokio::sync::Semaphore;

fn delta(message: &str, text: &str) -> (&'static str, Value) {
    ("assistant.message_delta", json!({"messageId": message, "deltaContent": text}))
}

#[derive(Default)]
struct Names(parking_lot::Mutex<Vec<String>>);

impl Titles for Names {
    fn started(&self, _ws: &Arc<Workspace>, chat: &str) {
        self.0.lock().push(chat.to_owned());
    }
}

#[tokio::test]
async fn a_project_chat_starts_naming_once_the_model_answers_even_after_a_retry() {
    let folder = tempfile::tempdir().unwrap();
    let gate = Arc::new(Semaphore::new(0));
    let wait = gate.clone();
    let host = start(folder.path(), &["project", "plain"], move |session, prompt| {
        if session == "project" && prompt.starts_with("Try") {
            return Play { error: Some(RpcError::disconnected()), ..Play::default() };
        }
        says("Done.").after(vec![delta("1", "Done"), delta("1", ".")]).when(&wait)
    });
    let names = Arc::new(Names::default());
    host.ws.put_titles(names.clone());
    host.ws.write().chat_mut("project").unwrap().project_id = Some("p".into());
    let sent = host.send("project", "Try");
    assert!(names.0.lock().is_empty());
    host.until("first output starts naming", |_| !names.0.lock().is_empty()).await;
    assert_eq!(host.harness.prompts().len(), 2);
    assert!(host.run(&sent).first_token_ms.is_some());
    gate.add_permits(3);
    sent.clone().finished().await.unwrap();
    assert!(host.run(&sent).extra.at("timing").has("firstToken"));
    host.send("project", "Continue").finished().await.unwrap();
    let plain = host.send("plain", "Hello");
    assert_eq!(&*names.0.lock(), &["project", "plain"]);
    plain.finished().await.unwrap();
}

#[tokio::test]
async fn a_project_chat_without_streamed_output_is_named_at_the_end_unless_archived() {
    let folder = tempfile::tempdir().unwrap();
    let host = start(folder.path(), &["quiet", "archived"], |_, _| says("Done."));
    let names = Arc::new(Names::default());
    host.ws.put_titles(names.clone());
    for id in ["quiet", "archived"] {
        host.ws.write().chat_mut(id).unwrap().project_id = Some("p".into());
        let sent = host.send(id, "Try");
        if id == "archived" {
            host.ws.write().chat_mut(id).unwrap().archived = Some(true);
        }
        sent.finished().await.unwrap();
    }
    assert_eq!(&*names.0.lock(), &["quiet"]);
}

fn tool(id: &str, name: &str) -> Vec<(&'static str, Value)> {
    vec![
        ("tool.execution_start", json!({"toolCallId": id, "toolName": name, "arguments": {"command": "ls"}})),
        ("tool.execution_complete", json!({"toolCallId": id, "success": true, "result": {"content": "a.txt"}})),
    ]
}

#[tokio::test]
async fn timing_records_the_current_session_and_separates_text_from_first_activity() {
    let folder = tempfile::tempdir().unwrap();
    let host = start(folder.path(), &["c"], |_, _| {
        let mut events = tool("t1", "shell");
        events.push(delta("1", "Done."));
        says("Done.").after(events)
    });
    let sent = host.send("c", "Look.");
    sent.clone().finished().await.unwrap();
    let run = host.run(&sent);
    let timing = run.extra.at("timing");
    for phase in ["modelChecked", "toolsPrepared", "promptReady", "opening", "firstToken", "firstText"] {
        assert!(timing.has(phase), "{phase}: {timing}");
    }
    assert!(timing.whole("firstToken").unwrap() <= timing.whole("firstText").unwrap());
    let path = std::fs::read_dir(host.ws.dir().join("spans"))
        .unwrap()
        .map(|entry| entry.unwrap().path())
        .find(|path| path.file_name().unwrap().to_string_lossy().starts_with("turn-timing-"))
        .unwrap();
    let line = std::fs::read_to_string(path).unwrap();
    let span: Value = serde_json::from_str(line.trim()).unwrap();
    assert_eq!(span.at("resumed"), &json!(false));
    assert_eq!(span.at("phases"), timing);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_message_is_answered_and_its_run_says_how() {
    let folder = tempfile::tempdir().unwrap();
    let host = start(folder.path(), &["c"], |_, _| {
        let mut events = vec![delta("1", "Let me look.")];
        events.extend(tool("t1", "shell"));
        events.extend([delta("2", "There is "), delta("2", "one file.")]);
        events.push(("assistant.usage", json!({"model": "m", "inputTokens": 10, "outputTokens": 5})));
        says("There is one file.").after(events)
    });
    let sent = host.send("c", "What is here?");
    sent.clone().finished().await.unwrap();
    let run = host.run(&sent);
    assert_eq!((run.status.as_str(), run.ending.as_deref(), run.detail.as_deref()), ("Completed", None, Some("")));
    assert_eq!(host.said("c"), pairs(&[("user", "What is here?"), ("assistant", "Let me look."), ("assistant", "There is one file.")]));
    assert_eq!(
        run.steps.iter().map(|step| (step.name.clone().unwrap(), step.status.clone().unwrap(), step.output.clone().unwrap_or_default())).collect::<Vec<_>>(),
        [("shell".to_owned(), "Done".to_owned(), "a.txt".to_owned())]
    );
    assert_eq!(
        run.model.as_ref().map(|model| (model.text("model"), model.text("provider"), model.text("harness"))),
        Some((Some("m"), Some("codex"), Some("botkins")))
    );
    assert!(run.finished.is_some() && !run.extra.has("recovery") && run.extra.text("eventId").is_some());
    let chat = host.chat("c");
    assert_eq!((chat.text("title"), chat.at("unread"), chat.at("established")), (Some("What is here?"), &json!(true), &json!(true)));
    assert_eq!(chat.at("sessions").at("botkins"), &json!({"accountPerson": "owner", "through": 3}));
    assert!(host.ws.active.is_empty());
    let spec = host.harness.called(call::OPEN)[0].at("spec").clone();
    assert_eq!(
        (spec.text("sessionId"), spec.at("established"), spec.at("model").text("model"), spec.text("approval")),
        (Some("c"), &json!(false), Some("m"), Some("ask"))
    );
    assert!(spec.text("instructions").unwrap().contains("You are Ada."));

    // The next one goes on with the same session.
    host.send("c", "Thanks").finished().await.unwrap();
    let opened = host.harness.called(call::OPEN);
    assert_eq!((opened.len(), opened[1].at("spec").at("established"), opened[1].at("spec").at("hasReplies")), (2, &json!(true), &json!(true)));
    assert!(host.harness.prompts()[1].starts_with("Thanks"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn messages_that_wait_are_read_together_when_one_person_wrote_them() {
    let folder = tempfile::tempdir().unwrap();
    let gate = Arc::new(Semaphore::new(0));
    let held = gate.clone();
    let host = start(folder.path(), &["c"], move |_, prompt| if prompt.starts_with("first") { says("one").when(&held) } else { says("the rest") });
    host.send("c", "first");
    host.until("it works", |host| !host.harness.prompts().is_empty()).await;
    assert!(host.send_with("c", "second", json!({"delivery": "queue"})).queued);
    assert!(host.send_with("c", "third", json!({"delivery": "queue"})).queued);
    assert_eq!(host.ws.read().key("pendingMessages").list("c").len(), 2);
    gate.add_permits(1);
    host.quiet().await;
    assert_eq!(host.said("c"), pairs(&[("user", "first"), ("assistant", "one"), ("user", "second"), ("user", "third"), ("assistant", "the rest")]));
    let prompts = host.harness.prompts();
    assert_eq!(prompts.len(), 2, "read in one turn");
    assert!(
        prompts[1].starts_with("[Botkins] The person sent 2 messages while you were busy.") && prompts[1].contains("Message 1:\nsecond\n\nMessage 2:\nthird"),
        "{}",
        prompts[1]
    );
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_message_joins_the_reply_under_way_when_it_can() {
    let folder = tempfile::tempdir().unwrap();
    let gate = Arc::new(Semaphore::new(0));
    let held = gate.clone();
    let host = start(folder.path(), &["c"], move |_, _| says("done").after(vec![delta("1", "Working")]).when(&held).steerable());
    let sent = host.send("c", "Start");
    // STEERABLE precedes the first delta. This test expects the partial reply to be saved before the added message.
    host.until("the reply is under way and takes messages", |host| {
        host.ws.active.get("c").is_some_and(|turn| {
            let state = turn.state();
            state.steer.is_some() && state.live.stream == "Working"
        })
    })
    .await;
    host.send_with("c", "Also this", json!({"delivery": "steer"}));
    host.until("it was added", |host| host.said("c").len() == 3).await;
    gate.add_permits(1);
    sent.finished().await.unwrap();
    host.quiet().await;
    assert_eq!(host.said("c"), pairs(&[("user", "Start"), ("assistant", "Working"), ("user", "Also this"), ("assistant", "done")]));
    let steered = host.harness.called(call::STEER);
    assert_eq!(steered.len(), 1);
    assert!(steered[0].at("message").text("prompt").unwrap().contains("Also this"));
    assert_eq!(host.harness.prompts().len(), 1, "no turn of its own");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn words_said_into_a_live_display_go_in_now_whatever_way_of_sending_they_name() {
    let folder = tempfile::tempdir().unwrap();
    let gate = Arc::new(Semaphore::new(0));
    let held = gate.clone();
    let host = start(folder.path(), &["c"], move |_, _| says("done").after(vec![delta("1", "Working")]).when(&held).steerable());
    let sent = host.send("c", "Start");
    // STEERABLE precedes the first delta. This test expects the partial reply to be saved before the added message.
    host.until("the reply is under way and takes messages", |host| {
        host.ws.active.get("c").is_some_and(|turn| {
            let state = turn.state();
            state.steer.is_some() && state.live.stream == "Working"
        })
    })
    .await;
    let heard = Arc::new(std::sync::Mutex::new(Vec::new()));
    let (turn, hears) = (host.ws.active.get("c").unwrap(), heard.clone());
    let correct: bk_core::Corrects = Arc::new(move |text| {
        hears.lock().unwrap().push(text);
        Box::pin(async { Ok(true) })
    });
    host.ws.engine().corrects_display(&host.ws, &turn, Some(correct));
    // A phone's voice names the busy setting of its typed messages.
    host.send_with("c", "Typed, and it waits", json!({"delivery": "queue"}));
    host.send_with("c", "Actually the blue one", json!({"delivery": "queue", "voiceId": "v:1"}));
    host.until("it was added", |host| host.said("c").len() == 3).await;
    // Once the work on the screen is over, words said go to the model as before.
    host.ws.engine().corrects_display(&host.ws, &turn, None);
    host.send_with("c", "And then tell me", json!({"delivery": "steer", "voiceId": "v:2"}));
    host.until("the model got it", |host| !host.harness.called(call::STEER).is_empty()).await;
    // This turn, and the one for what waited.
    gate.add_permits(2);
    sent.finished().await.unwrap();
    host.quiet().await;
    let steered = host.harness.called(call::STEER);
    assert_eq!(steered.len(), 1);
    let prompt = steered[0].at("message").text("prompt").unwrap();
    assert!(prompt.contains("And then tell me") && !prompt.contains("the blue one") && !prompt.contains("Typed, and it waits"), "{prompt}");
    assert_eq!(*heard.lock().unwrap(), ["Actually the blue one"], "the display got the person's own words, and only what was said into it");
    let state = host.ws.read();
    let marks: Vec<bool> = state.chat("c").unwrap().messages.iter().filter(|m| m.role == "user").map(|m| m.extra.yes("computerSteer")).collect();
    assert_eq!(marks, [false, true, false, false]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn stop_ends_a_turn_at_once_and_the_next_message_goes() {
    let folder = tempfile::tempdir().unwrap();
    let host = start(folder.path(), &["c"], |_, prompt| {
        if prompt.starts_with("long") { says("never").after(vec![delta("1", "So far")]).when(&Arc::new(Semaphore::new(0))) } else { says("ok") }
    });
    let sent = host.send("c", "long");
    host.until("it writes", |host| host.ws.active.get("c").is_some_and(|turn| turn.state().live.stream == "So far")).await;
    host.send_with("c", "next", json!({"delivery": "queue"}));
    host.ws.engine().stop(&host.ws, "c", bk_base::Map::new()).await.unwrap();
    sent.clone().finished().await.unwrap();
    host.quiet().await;
    let run = host.run(&sent);
    assert_eq!((run.status.as_str(), run.ending.as_deref()), ("Stopped", Some("stopped")));
    assert_eq!(host.said("c"), pairs(&[("user", "long"), ("assistant", "So far"), ("user", "next"), ("assistant", "ok")]));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_turn_that_fails_says_why_and_can_be_sent_again() {
    let folder = tempfile::tempdir().unwrap();
    let host = start(folder.path(), &["c"], |_, _| Play { error: Some(RpcError::coded("invalid_request", "The model refused this.")), ..Play::default() });
    let sent = host.send("c", "Try");
    sent.clone().finished().await.unwrap();
    let run = host.run(&sent);
    assert_eq!((run.status.as_str(), run.ending.as_deref(), run.detail.as_deref()), ("Needs you", Some("failed"), Some("The model refused this.")));
    assert_eq!(host.said("c"), pairs(&[("user", "Try")]));
    host.harness.plays(|_, _| says("Now it works."));
    let again = host.engine.retry(&host.ws, &run.id, true).unwrap();
    again.clone().finished().await.unwrap();
    assert_eq!(host.run(&again).status, "Completed");
    assert_eq!(host.said("c"), pairs(&[("user", "Try"), ("user", "Try"), ("assistant", "Now it works.")]));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_turn_whose_harness_goes_away_goes_on_once() {
    let folder = tempfile::tempdir().unwrap();
    let gone = || Play { error: Some(RpcError::disconnected()), ..Play::default() };
    let host = start(folder.path(), &["cut", "early", "twice"], move |session, prompt| {
        let goes_on = prompt.starts_with("Continue the unfinished reply");
        match session {
            "cut" if !goes_on => {
                let mut events = vec![delta("1", "Let me look.")];
                events.extend(tool("t1", "shell"));
                events.push(delta("2", "There is "));
                gone().after(events)
            }
            "early" if !goes_on => gone(),
            "twice" => gone(),
            _ => says("There is one file.").after(vec![delta("3", "There is one "), delta("3", "file.")]),
        }
    });

    // It is asked to go on, and told what was done: the request alone would have it all done again.
    let sent = host.send("cut", "What is here?");
    sent.clone().finished().await.unwrap();
    let prompts = host.harness.prompts();
    assert_eq!(prompts.len(), 2);
    assert!(prompts[0].starts_with("What is here?"));
    let (asked, told) = prompts[1].split_once("The original request follows.\n\nWhat is here?").expect("it is asked to go on");
    assert!(asked.contains("If an action may already have happened and you cannot verify it, ask the person before repeating it."));
    assert!(told.contains("Earlier partial reply:\nThere is "), "{told}");
    assert!(told.contains("Recorded tool activity:\nDone: "), "{told}");
    let run = host.run(&sent);
    assert_eq!((run.status.as_str(), run.extra.has("recovery"), run.steps.iter().count()), ("Completed", false, 1));
    assert_eq!(host.said("cut"), pairs(&[("user", "What is here?"), ("assistant", "Let me look."), ("assistant", "There is one file.")]));
    // The session itself is opened anew, and goes on with its conversation.
    let opened: Vec<Value> = host.harness.called(call::OPEN).iter().map(|open| open.at("spec").at("sessionId").clone()).collect();
    assert_eq!(opened, [json!("cut"), json!("cut")]);

    // Nothing was done yet: it is asked to go on all the same, since nobody knows.
    let sent = host.send("early", "Hello");
    sent.clone().finished().await.unwrap();
    assert_eq!(host.run(&sent).status, "Completed");
    assert_eq!(host.said("early"), pairs(&[("user", "Hello"), ("assistant", "There is one file.")]));

    // A second loss ends it, and the person decides.
    let sent = host.send("twice", "Hello");
    sent.clone().finished().await.unwrap();
    let run = host.run(&sent);
    assert_eq!((run.status.as_str(), run.ending.as_deref(), run.extra.has("recovery")), ("Needs you", Some("failed"), false));
    assert_eq!(host.said("twice"), pairs(&[("user", "Hello")]));
    assert_eq!(host.harness.prompts().len(), 6);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn commands_answer_without_the_model() {
    let folder = tempfile::tempdir().unwrap();
    let host = start(folder.path(), &["c"], |_, _| says("hello"));
    for (text, answer) in [
        ("/help", "/help — Show the commands.\n/model — Choose the model.\n/permissions — Approvals.\n/deploy — Ships it."),
        ("/permissions allow-all", "Chat approval level set to allow-all."),
        ("/model model-m high", "Chat model set to Model M · high."),
    ] {
        let sent = host.send("c", text);
        sent.clone().finished().await.unwrap();
        assert_eq!(host.run(&sent).status, "Completed", "{text}: {:?}", host.run(&sent).detail);
        assert_eq!(host.said("c").last().unwrap(), &("command".to_owned(), answer.to_owned()), "{text}");
    }
    assert!(host.harness.prompts().is_empty());
    let chat = host.chat("c");
    assert_eq!((chat.text("approval"), chat.at("model")), (Some("all"), &json!({"model": "m", "provider": "codex", "reasoningEffort": "high"})));
    let unknown = host.send("c", "/nothing");
    unknown.clone().finished().await.unwrap();
    assert_eq!(host.run(&unknown).detail.as_deref(), Some("Unknown command /nothing. Type / to see this chat’s capabilities."));
    // A skill goes to the bot as it was typed.
    host.send("c", "/deploy now").finished().await.unwrap();
    assert!(host.harness.prompts()[0].starts_with("/deploy now"));
    // `/cost` leaves one line and no run.
    let runs = host.ws.read().runs().len();
    host.send("c", "/cost").finished().await.unwrap();
    let after = host.ws.read().runs().len();
    assert_eq!((after, host.said("c").last().unwrap().0.as_str()), (runs, "command"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_group_answers_one_after_the_other_and_a_name_calls_one() {
    let folder = tempfile::tempdir().unwrap();
    let host = start(folder.path(), &[], |session, _| if session.ends_with("ada") { says("Ada here.") } else { says("Bo here.") });
    host.ws.write().add_chat(Chat {
        id: "g".into(),
        bot_id: "ada".into(),
        bot_ids: Some(vec!["ada".into(), "bo".into()]),
        title: Some("Us".into()),
        time: 1,
        ..bk_state::Chat::default()
    });
    let sent = host.send("g", "Hello both");
    sent.clone().finished().await.unwrap();
    assert_eq!(
        (host.run(&sent).status.as_str(), host.said("g")),
        ("Completed", pairs(&[("user", "Hello both"), ("assistant", "Ada here."), ("assistant", "Bo here.")]))
    );
    let prompts = host.harness.prompts();
    assert!(prompts[1].contains("Person: Hello both\n\nAda: Ada here.\n\n(Reply as Bo.)"), "{}", prompts[1]);
    let named = host.send("g", "@Bo only you");
    named.clone().finished().await.unwrap();
    assert_eq!(host.said("g").len(), 5);
    let run = host.run(&named);
    assert_eq!(run.extra.at("speakers"), &json!(["bo"]));
    assert_eq!((run.extra.list("calls")[0].text("via"), run.extra.list("calls")[0].text("status")), (Some("mention"), Some("done")));
    let members = host.chat("g").at("members").clone();
    assert_eq!((members.at("ada").at("seen"), members.at("bo").at("seen")), (&json!(2), &json!(5)));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_bot_of_a_group_that_fails_leaves_the_others_their_say() {
    let folder = tempfile::tempdir().unwrap();
    let host = start(folder.path(), &[], |session, _| {
        if session.ends_with("ada") { Play { error: Some(RpcError::new("Out of order.")), ..Play::default() } } else { says("Bo here.") }
    });
    host.ws.write().add_chat(Chat {
        id: "g".into(),
        bot_id: "ada".into(),
        bot_ids: Some(vec!["ada".into(), "bo".into()]),
        time: 1,
        ..bk_state::Chat::default()
    });
    let sent = host.send("g", "Hello");
    sent.clone().finished().await.unwrap();
    let run = host.run(&sent);
    assert_eq!((run.status.as_str(), run.detail.as_deref()), ("Completed", Some("Ada: Out of order.")));
    assert_eq!(host.said("g"), pairs(&[("user", "Hello"), ("assistant", "Bo here.")]));
}

/// Stands for a widget that is still wanted.
struct Wanted;

impl bk_core::Widgets for Wanted {
    fn refresh_tools(&self, _: &Arc<Workspace>, _: &Arc<Turn>, _: &[Tool]) -> bk_base::Result<Vec<Tool>> {
        Ok(Vec::new())
    }

    fn check(&self, _: &State, _: &Chat, _: &Run) -> bk_base::Result<()> {
        Ok(())
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_widget_is_refreshed_in_a_session_of_its_own() {
    let folder = tempfile::tempdir().unwrap();
    let host = start(folder.path(), &["c"], |_, _| says("done"));
    host.ws.put_widgets(Arc::new(Wanted));
    host.send("c", "Hello").finished().await.unwrap();
    let options = json!({"widgetId": "w1", "widgetRevision": 1, "scheduleId": 1});
    // It ends in a failure here, as nothing was published; what it was asked with is what counts.
    let _ = host.send_with("c", "Read the step count.", options).finished().await;

    let opened = host.harness.called(call::OPEN);
    let (chat, refresh) = (opened.first().unwrap().at("spec"), opened.last().unwrap().at("spec"));
    assert_ne!(refresh.text("sessionId"), chat.text("sessionId"), "the chat's own session was used");
    assert!(refresh.yes("temporary") && refresh.yes("sourcesOnly") && refresh.yes("unattended"), "{refresh}");
    assert!(!refresh.yes("established") && !refresh.yes("hasReplies"), "{refresh}");
    assert!(refresh.text("instructions").unwrap().starts_with("Read the specified widget source."), "{refresh}");
    assert_eq!(refresh.text("context").unwrap_or_default(), "");
    assert_eq!(refresh.at("skills").at("directories"), &json!([]));
    let own = std::path::Path::new(refresh.text("folder").unwrap());
    assert!(own.parent().unwrap().ends_with("scratch/checks"), "{refresh}");
    assert!(!own.exists(), "its folder stayed behind");
}

/// A source that has to find something out before it has its tool.
#[derive(Default)]
struct Finds(Arc<std::sync::atomic::AtomicBool>);

impl bk_core::ToolSource for Finds {
    fn tools(&self, _: &Arc<Workspace>, _: &Arc<Turn>) -> Vec<Tool> {
        if !self.0.load(std::sync::atomic::Ordering::SeqCst) {
            return Vec::new();
        }
        vec![Tool::new("found_out", "Told apart.", json!({"type": "object"}), |_| async { Ok(bk_core::Answer::Text(String::new())) })]
    }

    fn ready(&self, _: &Arc<Workspace>, _: &Arc<Turn>) -> Option<bk_core::BoxFuture<()>> {
        let found = self.0.clone();
        Some(Box::pin(async move {
            tokio::time::sleep(std::time::Duration::from_millis(20)).await;
            found.store(true, std::sync::atomic::Ordering::SeqCst);
        }))
    }
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_session_opens_after_its_tools_sources_are_ready() {
    let folder = tempfile::tempdir().unwrap();
    let host = open_with(folder.path(), &Scripted::new(|_, _| says("done")), |_, registry| registry.tools(Arc::new(Finds::default())));
    let mut state = host.ws.write();
    *state.settings_mut() = json!({"model": {"provider": "codex", "model": "m"}, "approval": "ask"});
    state.bots_mut().push(bk_state::Bot { id: "ada".into(), name: "Ada".into(), ..bk_state::Bot::default() });
    state.add_chat(Chat { id: "c".into(), bot_id: "ada".into(), time: 1, ..Chat::default() });
    drop(state);
    host.send("c", "Hello").finished().await.unwrap();
    let opened = host.harness.called(call::OPEN);
    let names: Vec<&str> = opened[0].at("spec").list("tools").iter().filter_map(|tool| tool.text("name")).collect();
    assert!(names.contains(&"found_out"), "{names:?}");
}

/// What a bot remembers, of which something is removed at the moment a session reads it.
struct Forgetful {
    engine: std::sync::Weak<bk_engine::TurnEngine>,
    /// The patterns were made ready, with the state free.
    ready: std::sync::atomic::AtomicBool,
    reads: std::sync::atomic::AtomicUsize,
}

impl bk_core::Personal for Forgetful {
    fn ready(&self) {
        assert!(!bk_state::Store::is_held(), "everyone waits for the patterns");
        self.ready.store(true, std::sync::atomic::Ordering::SeqCst);
    }

    fn context(&self, _prompting: &bk_core::Prompting) -> bk_core::Known {
        assert!(self.ready.load(std::sync::atomic::Ordering::SeqCst), "it was asked before the patterns were there");
        assert!(!bk_state::Store::is_held(), "everyone waits while files are read");
        let first = self.reads.fetch_add(1, std::sync::atomic::Ordering::SeqCst) == 0;
        if first {
            // The person removes it now, in another thread. What sessions were told is no part of the state, so that goes at once.
            let engine = self.engine.upgrade().expect("the engine");
            std::thread::spawn(move || engine.forget_told(None)).join().expect("forgotten");
        }
        let remembered = if first { "Remembers: the old address." } else { "Remembers nothing." };
        bk_core::Known { profile: remembered.into(), ..bk_core::Known::default() }
    }
}

/// What a session is told is read from the state as it is then, and from files, and nobody waits for it. Memory that is removed
/// before it is written down must be in neither the prompt nor the file.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn memory_removed_while_a_session_begins_is_not_told_to_it() {
    let folder = tempfile::tempdir().unwrap();
    let host = start(folder.path(), &["c"], |_, _| says("done"));
    host.ws.put_personal(Arc::new(Forgetful { engine: Arc::downgrade(&host.engine), ready: false.into(), reads: 0.into() }));
    host.send("c", "Hello").finished().await.unwrap();
    let opened = host.harness.called(call::OPEN)[0].to_string();
    assert!(opened.contains("Remembers nothing.") && !opened.contains("the old address"), "{opened}");
    let kept: Vec<String> =
        std::fs::read_dir(folder.path().join("session-prompts")).unwrap().flatten().map(|file| std::fs::read_to_string(file.path()).unwrap()).collect();
    assert!(!kept.is_empty() && kept.iter().all(|record| !record.contains("the old address")), "{kept:?}");
}

#[tokio::test]
async fn stale_todos_cannot_extend_a_confirmed_delivery_and_shadow_does_not_override_the_loop() {
    use bk_core::objective::Objective;
    use bk_proto::session::{CompletionCheck, ask};
    use sha2::{Digest, Sha256};
    use tokio_util::sync::CancellationToken;
    let active = bk_base::experiments::enabled("templates");
    if !active && !bk_base::experiments::enabled("shadow") {
        return;
    }
    for confirm in [false, true] {
        let folder = tempfile::tempdir().unwrap();
        let gate = Arc::new(Semaphore::new(0));
        let wait = gate.clone();
        let answer = "Your calendar is clear tomorrow.";
        let question = "What’s on my calendar tomorrow?";
        let host = start(folder.path(), &["c"], move |_, prompt| if prompt.contains(question) { says(answer).when(&wait) } else { says("Checked again.") });
        host.harness.native_history.set(()).unwrap();
        let sent = host.send("c", question);
        host.until("a native send", |h| !h.harness.called(call::SEND).is_empty()).await;
        let first = &host.harness.called(call::SEND)[0];
        let session = first.text("sessionId").unwrap();
        assert_eq!(first["message"]["checkCompletion"], true, "{}", first["message"]["prompt"]);
        let history = host.engine.asked(&host.ws, ask::HISTORY, json!({"sessionId":session,"nativeHistory":false}), CancellationToken::new()).await.unwrap();
        let access = history.filled("access").unwrap();
        let turn = host.ws.active.get("c").unwrap();
        let objective = turn.parts.get::<Objective>().unwrap();
        let result = json!({"events":[]});
        let mut check = CompletionCheck { revision: 0, generations: 1, results: vec![Sha256::digest(result.to_string().as_bytes()).into()], confirm: false };
        let query = |probe: &CompletionCheck| {
            host.engine.asked(&host.ws, ask::NATIVE_ACCESS, json!({"sessionId":session,"access":access,"completion":probe}), CancellationToken::new())
        };
        assert_eq!(query(&check).await.unwrap(), true, "a forged model result is insufficient");
        objective.empty_agenda(&result, Arc::new(|| true));
        let preview = query(&check).await.unwrap();
        if active {
            assert_eq!(preview["answer"], answer)
        } else {
            assert_eq!(preview, true)
        }
        host.ws.write().run_mut(&turn.run_id).unwrap().extra.insert("todos".into(), json!([{"status":"pending","content":"Old plan"}]));
        if confirm {
            check.confirm = true;
            assert_eq!(query(&check).await.unwrap(), preview);
        }
        gate.add_permits(1);
        sent.finished().await.unwrap();
        let sends = host.harness.called(call::SEND);
        assert_eq!(sends.len(), if confirm && active { 1 } else { 2 });
        if let Some(next) = sends.get(1) {
            assert!(next["message"].get("checkCompletion").is_none());
        }
    }
}

#[tokio::test]
async fn short_limit_trial_never_displaces_a_selected_backup() {
    let active = bk_base::experiments::enabled("short-limit");
    for configure in ["none", "bot", "workspace"] {
        let folder = tempfile::tempdir().unwrap();
        let host = start(folder.path(), &["c"], |_, _| says("Done."));
        host.harness.native_history.set(()).unwrap();
        let backup = json!({"model":"alternate","provider":"other"});
        {
            let mut state = host.ws.write();
            if configure == "workspace" {
                state.settings_mut()["backupModel"] = backup;
            } else if configure == "bot" {
                let id = state.chat("c").unwrap().bot_id.clone();
                state.bot_mut(&id).unwrap().extra.insert("backupModel".into(), backup);
            }
        }
        host.send("c", "Check the log.").finished().await.unwrap();
        let requests = host.harness.called(call::SEND);
        assert_eq!(requests.len(), 1);
        let message = &requests[0]["message"];
        assert_eq!(message["retryShortLimit"] == true, active && configure == "none", "{configure}");
    }
}

#[tokio::test]
async fn segment_classifications_distinguish_explicit_replies_from_unmarked_waits_privately() {
    for consent in [false, true] {
        let folder = tempfile::tempdir().unwrap();
        let host = start(folder.path(), &["c"], |_, _| {
            says("Private expense").after(vec![
                delta("secret-id", "Private update"),
                ("assistant.message_phase", json!({"messageId":"secret-id","phase":"commentary"})),
                delta("untrusted-id", "Private words"),
                ("session.background_wait", json!({"count":1})),
                ("session.background_resumed", json!({})),
                delta("another-id", "Private expense"),
                ("assistant.message_phase", json!({"messageId":"another-id","phase":"final_answer"})),
            ])
        });
        host.ws.services.put(Arc::new(bk_core::OutcomeDiagnostics(Box::new(move || consent))));
        host.send("c", "Private question").finished().await.unwrap();
        host.quiet().await;
        let path = std::fs::read_dir(host.ws.dir().join("spans"))
            .unwrap()
            .map(|p| p.unwrap().path())
            .find(|p| p.file_name().unwrap().to_string_lossy().starts_with("turn-timing-"))
            .unwrap();
        let span: Value = serde_json::from_str(std::fs::read_to_string(path).unwrap().trim()).unwrap();
        if !consent {
            assert!(!span.has("outcome"));
            continue;
        }
        let rows = span.at("outcome").list("segments");
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0]["reason"], "commentary");
        assert_eq!(rows[0]["final"], false);
        assert_eq!(rows[1]["boundary"], "wait");
        assert_eq!(rows[1]["reason"], "unmarked-wait");
        assert_eq!(rows[1]["final"], true);
        assert_eq!(rows[2]["purpose"], "answer");
        assert_eq!(rows[2]["reason"], "terminal");
        assert_ne!(rows[1]["segment"], rows[2]["segment"]);
        for row in rows {
            assert_eq!(row["revision"], 0);
            assert_eq!(row["speaker"], 0);
        }
        let logged = span.at("outcome").to_string();
        for secret in ["Private", "secret-id", "untrusted-id", "another-id", r#""ada""#] {
            assert!(!logged.contains(secret));
        }
    }
}
