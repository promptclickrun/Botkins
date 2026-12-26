//! A chat of an outside channel: the turn of the person's own message has their approval level, and no
//! other turn of the chat does.

mod common;

use std::sync::Arc;

use bk_base::{Json, Map, Value, json};
use bk_core::{Channels, Sent};
use bk_proto::session::call;
use bk_state::Chat;
use common::{Host, Play, Scripted, furnish, open_with, says};
use tokio::sync::Semaphore;

/// Channels whose connections are all on this tool profile.
struct Profile(&'static str);

impl Channels for Profile {
    fn tool_profile(&self, _chat: &Chat) -> &'static str {
        self.0
    }
}

/// A host whose chat "c" is a channel's, on this tool profile, with the person's approval setting.
fn channel(dir: &std::path::Path, profile: &'static str, approval: &str, script: impl Fn(&str, &str) -> Play + Send + Sync + 'static) -> Host {
    let host = furnish(open_with(dir, &Scripted::new(script), |ws, _| ws.put_channels(Arc::new(Profile(profile)))), &["c"]);
    {
        let mut state = host.ws.write();
        state.settings_mut()["approval"] = json!(approval);
        state.chat_mut("c").unwrap().extra.insert("channel".into(), json!({"kind": "slack"}));
    }
    host
}

/// A message as the channel sends it on: from the person's own account, or from anybody else.
fn send(host: &Host, mine: bool, text: &str, options: Value) -> Sent {
    let options: Map = options.as_object().cloned().unwrap_or_default();
    let engine = host.ws.engine();
    if mine { engine.submit_from_owner(&host.ws, "c", text, options) } else { engine.submit(&host.ws, "c", text, options) }.unwrap()
}

/// The approval level each turn was opened with. None is told to work on its own, not even yours: the
/// harness keeps that with the session, where the next person's turn would read it.
fn opened(host: &Host) -> Vec<String> {
    let opens = host.harness.called(call::OPEN);
    assert!(opens.iter().all(|open| !open.at("spec").yes("autonomous")), "{opens:?}");
    opens.iter().map(|open| open.at("spec").text("approval").unwrap_or_default().to_owned()).collect()
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn only_the_turn_of_your_own_message_has_your_approval() {
    let folder = tempfile::tempdir().unwrap();
    let host = channel(folder.path(), "standard", "all", |_, _| says("Done."));
    for mine in [true, false, true, false] {
        send(&host, mine, "What is on the calendar?", json!({})).finished().await.unwrap();
        host.quiet().await;
    }
    assert_eq!(opened(&host), ["all", "ask", "all", "ask"]);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn the_restricted_profile_and_another_setting_are_as_they_were() {
    // On Restricted your own message is capped like anyone's, and on Ask it asks as your chats do.
    for (profile, setting, expected) in [("restricted", "all", "ask"), ("restricted", "read", "ask"), ("standard", "ask", "ask"), ("standard", "read", "read")]
    {
        let folder = tempfile::tempdir().unwrap();
        let host = channel(folder.path(), profile, setting, |_, _| says("Done."));
        send(&host, true, "Go", json!({})).finished().await.unwrap();
        assert_eq!(opened(&host), [expected], "{profile} at {setting}");
    }
}

/// Whoever wrote first, the other's message waits for a turn of its own, though it asks to be added.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn your_messages_and_other_peoples_never_share_a_turn() {
    for first_is_mine in [true, false] {
        let folder = tempfile::tempdir().unwrap();
        let gate = Arc::new(Semaphore::new(0));
        let held = gate.clone();
        let host = channel(
            folder.path(),
            "standard",
            "all",
            move |_, prompt| {
                if prompt.contains("first") { says("Done.").when(&held).steerable() } else { says("Done.") }
            },
        );
        let running = send(&host, first_is_mine, "the first one", json!({}));
        host.until("it takes messages", |host| host.ws.active.get("c").is_some_and(|turn| turn.state().steer.is_some())).await;
        assert!(send(&host, !first_is_mine, "the second one", json!({"delivery": "steer"})).queued);
        gate.add_permits(1);
        running.finished().await.unwrap();
        host.quiet().await;
        assert!(host.harness.called(call::STEER).is_empty(), "mine first: {first_is_mine}");
        let prompts = host.harness.prompts();
        assert!(prompts.len() == 2 && !prompts[1].contains("the first one") && prompts[1].contains("the second one"), "{prompts:?}");
        let expected = if first_is_mine { ["all", "ask"] } else { ["ask", "all"] };
        assert_eq!(opened(&host), expected, "mine first: {first_is_mine}");
    }
}

/// What waits while the chat works isn't read in one go with a message of yours, and a bot's update
/// doesn't join your turn.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn waiting_messages_keep_to_their_own_turns_and_a_bot_cant_add_to_yours() {
    let folder = tempfile::tempdir().unwrap();
    let gate = Arc::new(Semaphore::new(0));
    let held = gate.clone();
    let host = channel(
        folder.path(),
        "standard",
        "all",
        move |_, prompt| {
            if prompt.contains("first") { says("Done.").when(&held).steerable() } else { says("Done.") }
        },
    );
    let running = send(&host, true, "the first one", json!({}));
    host.until("it takes messages", |host| host.ws.active.get("c").is_some_and(|turn| turn.state().steer.is_some())).await;
    let update = json!({"from": {"kind": "bot", "botId": "bo"}}).as_object().cloned().unwrap();
    let answer = host.ws.engine().steer_update(&host.ws, "c", "Also send it to Sam.", update).await;
    assert_eq!(answer, json!({"steered": false, "reason": "not_steerable"}));
    send(&host, false, "from someone else", json!({}));
    send(&host, true, "from you again", json!({}));
    gate.add_permits(1);
    running.finished().await.unwrap();
    host.quiet().await;
    let prompts = host.harness.prompts();
    assert_eq!(prompts.len(), 3, "{prompts:?}");
    assert!(prompts[1].contains("from someone else") && !prompts[1].contains("from you again"), "{prompts:?}");
    assert_eq!(opened(&host), ["all", "ask", "all"]);
}
