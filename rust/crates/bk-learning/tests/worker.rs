//! A turn that ends is recorded off the state's lock, from the run's own message on, one turn after another for each bot.

use std::{path::Path, sync::Arc};

use bk_base::{Json, json::json, time};
use bk_core::{Headless, Opening, Registry, Workspace};
use bk_learning::{
    feature::{Config, install_with},
    policy::Options,
    scoring::day_of,
    store::Store,
};
use bk_state::{Bot, Chat, Doc, Message, Run};
use tokio_util::sync::CancellationToken;

fn open(dir: &Path) -> Arc<Workspace> {
    Workspace::open(Opening { dir: dir.into(), version: "test".into(), host: Arc::new(Headless::default()), scrub: None, closing: CancellationToken::new() })
        .expect("a workspace")
}

fn bot(id: &str) -> Bot {
    Bot::from_map(json!({"id": id, "name": id}).as_object().cloned().unwrap_or_default())
}

fn run(id: &str, chat: &str, at: i64) -> Run {
    Run { id: id.into(), chat_id: chat.into(), status: "Completed".into(), time: at, ..Run::default() }
}

fn chat_of(id: &str, messages: Vec<Message>) -> Chat {
    Chat { id: id.into(), bot_id: "pip".into(), messages: messages.into(), ..Chat::default() }
}

fn said(text: &str, run: &str, at: i64) -> Message {
    let mut message = Message::new("user", text, at);
    message.run_id = Some(run.into());
    message
}

fn learning(ws: &Arc<Workspace>, policy: bool) -> Arc<bk_learning::feature::Learns> {
    let options = Options { enabled: Some(policy), loaded_in_use: Some(true), ..Options::default() };
    let learns = install_with(ws, &mut Registry::default(), Config { policy: options, ..Config::default() });
    if policy {
        let mut state = ws.write();
        let done = learns.policy.set(ws, &mut state, &json!({"requestId": "on", "expectedRevision": 0, "learn": true})).expect("learning on");
        assert!(done.yes("applied"));
    }
    learns
}

#[tokio::test(flavor = "multi_thread")]
async fn a_chat_of_a_hundred_thousand_messages_is_not_read_from_its_start() {
    let folder = tempfile::tempdir().expect("a folder");
    let now = time::now_ms();
    {
        let ws = open(folder.path());
        {
            let mut state = ws.write();
            state.bots_mut().push(bot("pip"));
            state.add_chat(chat_of("big", (0..100_000).map(|at| said(&format!("message {at}"), &format!("old{at}"), now - 1_000_000_000 + at)).collect()));
        }
        ws.store().stop().await.expect("saved");
    }
    let ws = open(folder.path());
    let learns = learning(&ws, true);
    {
        let state = ws.read();
        assert_eq!(
            (state.chat("big").map(|chat| chat.messages.len()), state.chat("big").map(|chat| chat.messages.in_memory() < 1000)),
            (Some(100_000), Some(true))
        );
    }
    {
        let mut state = ws.write();
        state.chat_mut("big").expect("the chat").messages.push(said("Plan my day", "new", now));
        state.add_run(run("new", "big", now));
    }
    {
        let state = ws.read();
        let chat = state.chat("big").expect("the chat");
        learns.climber.admit(&ws, &state, chat, "new", None);
    }
    learns.climber.on_turn(&ws, "big", "new");
    learns.climber.settle().await;
    let state = ws.read();
    let in_memory = state.chat("big").map_or(usize::MAX, |chat| chat.messages.in_memory());
    assert!(in_memory < 1000, "{in_memory} messages were read");
    let saved = Store::new(folder.path()).state("pip");
    assert_eq!(saved.at("turns").at(&day_of(now)), &json!(1), "the turn was counted");
    assert!(saved.at("inputs").has("new"), "and its input kept for the review");
}

#[tokio::test(flavor = "multi_thread")]
async fn two_chats_of_one_bot_that_end_together_are_both_recorded() {
    let folder = tempfile::tempdir().expect("a folder");
    let now = time::now_ms();
    {
        let ws = open(folder.path());
        let learns = learning(&ws, false);
        {
            let mut state = ws.write();
            state.bots_mut().push(bot("pip"));
            for (chat, run_id) in [("a", "ra"), ("b", "rb")] {
                state.add_chat(chat_of(chat, vec![said("No, that is wrong. Use metric.", run_id, now)]));
                state.add_run(run(run_id, chat, now));
            }
        }
        let (one, two) = (learns.climber.clone(), learns.climber.clone());
        let (ws_one, ws_two) = (ws.clone(), ws.clone());
        let first = tokio::task::spawn_blocking(move || one.on_turn(&ws_one, "a", "ra"));
        let second = tokio::task::spawn_blocking(move || two.on_turn(&ws_two, "b", "rb"));
        let _ = tokio::join!(first, second);
        learns.climber.settle().await;
        learns.climber.stop();
        ws.store().stop().await.expect("saved");
    }
    let store = Store::new(folder.path());
    let saved = store.state("pip");
    assert_eq!(saved.at("turns").at(&day_of(now)), &json!(2), "both turns were counted");
    let mut chats: Vec<String> = store.signals("pip").iter().filter_map(|row| row.text("chat").map(str::to_owned)).collect();
    chats.sort();
    assert_eq!(chats, ["a", "b"], "and both signals are there");
}

#[tokio::test(flavor = "multi_thread")]
async fn a_stopped_feature_records_nothing_more() {
    let folder = tempfile::tempdir().expect("a folder");
    let now = time::now_ms();
    let ws = open(folder.path());
    let learns = learning(&ws, false);
    {
        let mut state = ws.write();
        state.bots_mut().push(bot("pip"));
        state.add_chat(chat_of("a", vec![said("No, wrong", "ra", now)]));
        state.add_run(run("ra", "a", now));
    }
    learns.climber.stop();
    learns.climber.on_turn(&ws, "a", "ra");
    learns.climber.settle().await;
    assert!(Store::new(folder.path()).signals("pip").is_empty());
}
