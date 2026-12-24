//! What is said of a value that was set: by what the driver answers, the bot hears that the app took it, that nothing shows it, or that
//! it didn't. The answers are those of cua-driver 0.85.0. A Mac's `set_value` has one way of delivery and says `committed`; on Linux
//! and Windows it takes `delivery_mode` and says in `effect` whether it read the value back.

use std::{collections::VecDeque, sync::Arc};

use bk_base::{Error, Json, JsonMut, Result, Value, json};
use bk_computer::{
    Neighbours, Signal,
    computer::{ComputerUse, Context, Who},
    driver::Driver,
    tree::Reply,
};
use bk_core::{BoxFuture, Headless, Opening, Workspace};
use parking_lot::Mutex;
use tokio_util::sync::CancellationToken;

mod common;
use common::{Fake, payload_reply};

const SECRET: &str = "correct horse battery";

/// A driver whose `set_value` answers what the test says, in turn.
#[derive(Default)]
struct Sets {
    rest: Fake,
    answers: Mutex<VecDeque<Result<Value>>>,
    one_way: bool,
}

impl Driver for Sets {
    fn call_tool(&self, name: &str, args: Value, signal: Option<&Signal>) -> BoxFuture<Result<Reply>> {
        if name != "set_value" {
            return self.rest.call_tool(name, args, signal);
        }
        self.rest.log.lock().push((name.to_owned(), args));
        let answer = self.answers.lock().pop_front().expect("one call too many");
        Box::pin(async move { answer.map(|data| payload_reply(data, false)) })
    }

    fn one_way(&self, name: &str) -> bool {
        self.one_way && name == "set_value"
    }
}

struct World {
    computer: Arc<ComputerUse>,
    driver: Arc<Sets>,
    _ws: Arc<Workspace>,
    _dir: tempfile::TempDir,
}

fn world(platform: &str, answers: impl IntoIterator<Item = Result<Value>>) -> World {
    let dir = tempfile::tempdir().expect("a temporary folder");
    let ws = Workspace::open(Opening {
        dir: dir.path().join("data"),
        version: "test".into(),
        host: Arc::new(Headless::default()),
        scrub: None,
        closing: CancellationToken::new(),
    })
    .expect("a workspace");
    ws.write().settings_mut().put("computerUse", true);
    let driver = Arc::new(Sets { answers: Mutex::new(answers.into_iter().collect()), one_way: platform == "darwin", ..Sets::default() });
    let computer = ComputerUse::new(&ws, Neighbours::default(), driver.clone(), || None, Some(platform), Some(Default::default()));
    World { computer, driver, _ws: ws, _dir: dir }
}

impl World {
    async fn fill(&self) -> Result<Value> {
        let target = json!({"pid": 4242, "element_token": "tok-password"});
        let done = self.computer.secure_set_value(&target, SECRET, true, &Who::default(), None).await;
        let said = format!("{done:?}");
        assert!(!said.contains("correct") && !said.contains("battery"), "no part of the value is said: {said}");
        done
    }

    fn ways(&self) -> Vec<Value> {
        self.driver.rest.calls("set_value").iter().map(|args| args.at("delivery_mode").clone()).collect()
    }

    async fn set(&self, step: bool) -> Result<Value> {
        self.computer.observe(&json!({"pid": 4242, "window_id": "1001"}), &Who::default(), None).await.expect("observed");
        let mut ask = json!({"action": "set_value", "pid": 4242, "window_id": "1001", "element_token": "tok-search", "text": "Ada"});
        if step {
            ask["expect"] = "value_matches".into();
        }
        let (args, binding) = self.computer.preflight_act(&ask, None, step).await.expect("may be done");
        self.computer.act(&args, Some(&binding), &Context::default(), None).await
    }
}

#[tokio::test]
async fn a_fill_is_called_applied_only_where_the_app_was_seen_to_take_it() {
    for (platform, answer) in [
        ("darwin", json!({"effect": "confirmed", "route": "synthetic_events", "committed": "committed"})),
        ("linux", json!({"effect": "confirmed", "route": "accessibility", "summary": format!("Set [3] to '{SECRET}' (path=ax). Readback matched.")})),
        // The shape of a driver before 0.83.
        ("linux", json!({"ok": true, "effect": {"delivered": true}})),
    ] {
        let done = world(platform, [Ok(answer.clone())]).fill().await.expect("filled");
        assert_eq!((done.at("applied"), done.has("message")), (&json!(true), false), "{platform} {answer}");
    }
    for (platform, answer) in [
        // A web page or a browser on a Mac.
        ("darwin", json!({"effect": "unverifiable", "route": "accessibility", "committed": "unproven"})),
        // A password field of a Mac app's own: its text can't be read back.
        ("darwin", json!({"effect": "unverifiable", "route": "accessibility"})),
        ("linux", json!({"effect": "unverifiable", "summary": format!("Set [3] to '{SECRET}' (path=ax). Unconfirmed.")})),
        ("linux", json!({"effect": "suspected_noop", "summary": "Set [3]. Read back '••••'. Commit uncertain."})),
    ] {
        let done = world(platform, [Ok(answer.clone())]).fill().await.expect("sent");
        assert_eq!(done.at("applied"), &json!("unproven"), "{platform} {answer}");
        assert!(done.text("message").is_some_and(|message| message.contains("Observe the window before you submit")), "{done}");
    }
    let refused = world("darwin", [Ok(json!({"effect": "unverifiable", "committed": "not_committed"}))]).fill().await.expect_err("not taken");
    assert!(refused.message().starts_with("The app didn't take the value."), "{}", refused.message());
}

#[tokio::test]
async fn a_fill_tries_the_foreground_only_where_the_driver_has_that_way() {
    let background = || Err(Error::new("set_value: element [3] needs the focus-free input route, or delivery_mode:\"foreground\"."));
    let linux = world("linux", [background(), Ok(json!({"effect": "confirmed"}))]);
    assert_eq!(linux.fill().await.expect("filled in the foreground").text("deliveryMode"), Some("foreground"));
    assert_eq!(linux.ways(), ["background", "foreground"]);
    // The same call again would do nothing else.
    let mac = world("darwin", [background()]);
    mac.fill().await.expect_err("refused");
    assert_eq!(mac.ways().len(), 1);
}

#[tokio::test]
async fn a_field_that_kept_only_the_beginning_of_a_value_doesnt_give_it_away() {
    let cut = format!(
        "set_value did not take: the edit control [3] was sent '{SECRET}' (EM_REPLACESEL) but reads back 'correct ho'. The control may limit its text length."
    );
    let refused = world("win32", [Err(Error::new(cut))]).fill().await.expect_err("not taken");
    assert_eq!(refused.message(), "set_value did not take: the edit control [3] was sent '[REDACTED]' (EM_REPLACESEL) but reads back something else.");
}

#[tokio::test]
async fn an_action_that_sets_a_value_says_when_the_app_didnt_take_it() {
    let refused = world("darwin", [Ok(json!({"effect": "confirmed", "committed": "not_committed"}))]).set(false).await.expect_err("not taken");
    assert!(refused.message().starts_with("The app didn't take the value."), "{}", refused.message());
    for answer in [
        json!({"effect": "confirmed", "committed": "committed"}),
        json!({"effect": "unverifiable", "committed": "unproven"}),
        json!({"effect": "confirmed", "route": "accessibility"}),
    ] {
        assert_eq!(world("darwin", [Ok(answer.clone())]).set(false).await.expect("set"), answer, "what the driver says reaches the bot");
    }
    // In a sequence, the next step waits until the bot has looked.
    for (answer, reason) in [
        (json!({"effect": "confirmed", "committed": "not_committed"}), Some("delivery_uncertain")),
        (json!({"effect": "unverifiable", "committed": "unproven"}), Some("value_unproven")),
        (json!({"effect": "confirmed", "committed": "committed"}), None),
        (json!({"effect": "confirmed", "route": "accessibility"}), None),
    ] {
        let step = world("darwin", [Ok(answer.clone())]).set(true).await.expect("a step's outcome");
        assert_eq!((step.text("reason"), step.at("verified")), (reason, &json!(false)), "{answer}: {step}");
    }
}
