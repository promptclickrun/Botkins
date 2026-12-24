//! Where a chat's model comes from: its own choice, then its bot's, then the person's default. Clearing a choice
//! removes it, a change during a reply starts with the next message, and a channel runs on its own choice or its
//! Lead's default. Follows `desktop/test/model-scope.test.mjs`.

mod common;

use std::sync::Arc;

use bk_base::{Json, Value, json};
use bk_core::rules;
use bk_proto::session::call;
use common::{Host, says, start};
use tokio::sync::Semaphore;

fn pick(model: &str) -> Value {
    json!({"provider": "codex", "model": model})
}

impl Host {
    async fn model(&self, scope: &str, id: Value, value: Value) {
        self.call("owner", "setModel", json!([scope, id, value])).await.unwrap();
    }

    /// What the chat runs on now.
    fn running(&self, chat: &str) -> String {
        let state = self.ws.read();
        self.engine.effective_model(&self.ws, &state, state.chat(chat).unwrap()).text("model").unwrap().to_owned()
    }

    /// The models that turns ran on, in order.
    fn ran(&self) -> Vec<String> {
        self.harness.called(call::OPEN).iter().map(|open| open.at("spec").at("model").text("model").unwrap_or_default().to_owned()).collect()
    }

    fn row(&self, chat: &str) -> Value {
        let state = self.ws.read();
        Value::Object(self.engine.chat_shown(&self.ws, &state, state.chat(chat).unwrap()))
    }

    /// `(from, to, scope, next)` of each line that says that the model changed.
    fn receipts(&self, chat: &str) -> Vec<(String, String, String, bool)> {
        let state = self.ws.read();
        let lines = state.chat(chat).unwrap().messages.iter().filter(|message| message.extra.has("modelSwitch"));
        lines
            .map(|message| {
                let switch = message.extra.at("modelSwitch");
                let word = |value: &Value, key: &str| value.text(key).unwrap_or_default().to_owned();
                (word(switch.at("from"), "model"), word(switch.at("to"), "model"), word(switch, "scope"), switch.yes("next"))
            })
            .collect()
    }

    async fn say(&self, chat: &str, text: &str) {
        self.send(chat, text).finished().await.unwrap();
        self.quiet().await;
    }
}

fn line(from: &str, to: &str, scope: &str, next: bool) -> (String, String, String, bool) {
    (from.into(), to.into(), scope.into(), next)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_choice_of_the_chats_wins_then_the_bots_then_the_default() {
    let folder = tempfile::tempdir().unwrap();
    let host = start(folder.path(), &["old", "new", "last"], |_, _| says("Done."));
    assert_eq!(host.running("new"), "m");
    host.model("bot", json!("ada"), pick("mid-1")).await;
    // A chat from before keeps what it had. One that has nothing of its own takes the bot's default.
    assert_eq!(host.running("old"), "m");
    host.model("chat", json!("new"), pick("big-1")).await;
    assert_eq!(host.running("new"), "big-1");
    host.model("chat", json!("new"), Value::Null).await;
    assert!(!host.chat("new").has("model"), "nothing is copied in its place");
    assert_eq!(host.running("new"), "mid-1");
    host.model("bot", json!("ada"), Value::Null).await;
    host.model("chat", json!("new"), Value::Null).await;
    host.model("chat", json!("last"), Value::Null).await;
    host.model("global", Value::Null, pick("big-1")).await;
    assert_eq!((host.running("new"), host.running("last")), ("big-1".into(), "big-1".into()), "an inherited value follows its source");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_chat_says_that_its_model_is_one_it_kept() {
    let folder = tempfile::tempdir().unwrap();
    let host = start(folder.path(), &["c"], |_, _| says("Done."));
    host.model("bot", json!("ada"), pick("mid-1")).await;
    host.model("chat", json!("c"), Value::Null).await;
    host.say("c", "hello").await;
    host.model("bot", json!("ada"), pick("big-1")).await;
    let row = host.row("c");
    assert_eq!((row.at("model").text("model"), row.at("modelKept")), (Some("mid-1"), &json!(true)));
    // The same model as the chat's own choice is no longer one it kept.
    host.model("chat", json!("c"), pick("mid-1")).await;
    assert_eq!((host.row("c").at("model").text("model"), host.row("c").at("modelKept")), (Some("mid-1"), &Value::Null));
    host.model("chat", json!("c"), Value::Null).await;
    assert_eq!(host.row("c").at("modelKept"), &Value::Null);
    assert_eq!(host.running("c"), "big-1");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_change_during_a_reply_starts_with_the_next_message() {
    let folder = tempfile::tempdir().unwrap();
    let gate = Arc::new(Semaphore::new(0));
    let waits = gate.clone();
    let host = start(folder.path(), &["c"], move |_, prompt| if prompt.contains("second") { says("Two.").when(&waits).steerable() } else { says("Done.") });
    host.say("c", "first").await;
    let turn = host.send("c", "second");
    host.until("the reply takes words", |host| host.shown("steerable").at("c") == &json!(true)).await;
    host.model("chat", json!("c"), json!({"provider": "codex", "model": "big-1", "reasoningEffort": "high"})).await;

    assert_eq!(host.running("c"), "m", "the reply under way keeps its model");
    assert_eq!(host.shown("steerable").at("c"), &json!(false));
    assert!(!host.row("c").has("turnModel"), "what the turn holds on to stays here");
    assert_eq!(host.receipts("c"), [line("m", "big-1", "chat", true)]);
    // Words that would have joined the reply wait, and say why they do.
    host.send_with("c", "third", json!({"delivery": "steer"}));
    let queued = host.shown("queued").list("c").to_vec();
    assert_eq!((queued.len(), queued[0].text("text"), queued[0].at("steerFailed")), (1, Some("third"), &json!(true)));

    // A change that is taken back lets them in again.
    host.model("chat", json!("c"), Value::Null).await;
    assert_eq!(host.shown("steerable").at("c"), &json!(true));
    host.model("chat", json!("c"), json!({"provider": "codex", "model": "big-1", "reasoningEffort": "high"})).await;
    let before = host.harness.called(call::STEER).len();
    gate.add_permits(100);
    turn.finished().await.unwrap();
    host.quiet().await;
    assert_eq!(host.harness.called(call::STEER).len(), before);
    assert!(!host.chat("c").has("turnModel"), "nothing is left behind");
    assert_eq!(host.running("c"), "big-1");
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_new_default_waits_too_and_reaches_only_chats_that_follow_it() {
    let folder = tempfile::tempdir().unwrap();
    let gate = Arc::new(Semaphore::new(0));
    let waits = gate.clone();
    let host = start(folder.path(), &["follows", "own"], move |_, prompt| if prompt.contains("go") { says("Yes.").when(&waits) } else { says("Done.") });
    host.model("chat", json!("own"), pick("mid-1")).await;
    let turns = [host.send("follows", "go"), host.send("own", "go")];
    host.until("both are asked", |host| host.harness.prompts().len() == 2).await;
    host.model("global", Value::Null, pick("big-1")).await;
    assert_eq!((host.running("follows"), host.running("own")), ("m".into(), "mid-1".into()));
    assert_eq!(host.receipts("follows"), [line("m", "big-1", "global", true)]);
    assert_eq!(host.receipts("own"), []);
    gate.add_permits(100);
    for turn in turns {
        turn.finished().await.unwrap();
    }
    host.say("follows", "again").await;
    assert_eq!(host.ran().last().map(String::as_str), Some("big-1"));
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn a_channel_runs_on_its_own_choice_or_its_leads_default() {
    let folder = tempfile::tempdir().unwrap();
    let host = start(folder.path(), &[], |_, _| says("Done."));
    host.model("bot", json!("ada"), pick("mid-1")).await;
    host.model("bot", json!("bo"), pick("big-1")).await;
    let id = host.call("owner", "createTopicChannel", json!([["ada", "bo"], "Plans", ""])).await.unwrap().as_str().unwrap().to_owned();
    assert!(rules::is_group(host.ws.read().chat(&id).unwrap()));
    let last = |host: &Host| host.ran().last().cloned().unwrap_or_default();
    assert_eq!(host.running(&id), "mid-1");
    host.say(&id, "@Ada hello").await;
    assert_eq!(last(&host), "mid-1");
    host.say(&id, "@Bo hello").await;
    assert_eq!(last(&host), "mid-1", "the Lead's default, not the specialist's");
    host.model("chat", json!(id), pick("small-1")).await;
    host.say(&id, "@Bo again").await;
    assert_eq!(last(&host), "small-1");
    host.model("chat", json!(id), Value::Null).await;
    host.say(&id, "@Bo once more").await;
    assert_eq!(last(&host), "mid-1");
    assert_eq!(host.receipts(&id).last(), Some(&line("small-1", "mid-1", "lead", false)));
    assert_eq!(host.ws.read().bot("bo").unwrap().model.as_ref().unwrap().text("model"), Some("big-1"), "the specialist's own default is untouched");
}
