//! The computer's notifications against the JavaScript ones: quiet hours, first lines, what `decide` makes of thousands of events, and the
//! notifier on a workspace of its own with clicks and button presses.

mod common;

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, PoisonError};

use bk_base::{Json, Value, json};
use bk_relay::notify::{Desk, Inputs, Notifier, decide, first_line, in_quiet_hours};
use bk_team::notify_targets::Routing;

fn routing(value: &Value) -> Routing {
    Routing {
        explicit: value.yes("explicit"),
        silent: value.yes("silent"),
        host: value.flag("host"),
        device_ids: None,
        message: value.text("message").map(str::to_owned),
    }
}

#[test]
fn the_rules_say_what_the_javascript_ones_say() {
    let cases = common::load("notify");
    let mut decided = 0;
    for case in &cases {
        let args = case.at("args");
        let got = match case.text("fn").unwrap_or_default() {
            "inQuietHours" => {
                let list = args.as_array().expect("args");
                Value::Bool(in_quiet_hours(&list[0], list[1].as_i64().unwrap_or(0), list[2].as_str()))
            }
            "firstLine" => {
                let list = args.as_array().expect("args");
                Value::String(first_line(&list[0], list[1].as_u64().unwrap_or(140) as usize))
            }
            "decide" => {
                let options = args.at("options");
                let resolved = options.has("resolved").then(|| routing(options.at("resolved")));
                let inputs = Inputs {
                    settings: options.has("settings").then(|| options.at("settings")),
                    focused: options.yes("focused"),
                    now_ms: options.whole("now").unwrap_or(0),
                    time_zone: options.text("timeZone"),
                    mine: options.yes("mine"),
                    resolved: resolved.filter(|_| !options.at("resolved").is_null()),
                    state: options.has("state").then(|| options.at("state")).filter(|state| !state.is_null()),
                };
                decided += 1;
                decide(&common::taken(args.at("event")), &inputs).unwrap_or(Value::Null)
            }
            other => panic!("unknown function {other}"),
        };
        common::check(case, case.text("fn").unwrap_or_default(), Ok(got));
    }
    assert!(decided >= 1500);
}

struct Fixture {
    state: Value,
    supported: bool,
    focused: bool,
    now: i64,
    resolved: Option<Routing>,
    shown: Mutex<Vec<Value>>,
    /// How often all of the state was asked for: a copy of every task and card.
    asked: AtomicUsize,
}

impl Desk for Fixture {
    fn state(&self) -> Value {
        self.asked.fetch_add(1, Ordering::Relaxed);
        self.state.clone()
    }
    fn bot(&self, id: &Value) -> Option<Value> {
        self.state.list("bots").iter().find(|bot| bot.at("id") == id).cloned()
    }
    fn board_item(&self, id: &Value) -> Option<Value> {
        self.state.list("board").iter().find(|item| item.at("id") == id).cloned()
    }
    fn focused(&self) -> bool {
        self.focused
    }
    fn notifies_owner(&self, chat_id: &str) -> bool {
        chat_id != "c-other"
    }
    fn proactive_eligible(&self, _person: &str, bot_id: &Value) -> bool {
        bot_id.as_str() != Some("b3")
    }
    fn routine_targets(&self, _chat: &Value, _run: &Value) -> Option<Routing> {
        self.resolved.clone()
    }
    fn chat(&self, chat_id: &str) -> Option<Value> {
        self.state.list("chats").iter().find(|chat| chat.text("id") == Some(chat_id)).cloned()
    }
    fn run(&self, _run_id: &str) -> Option<Value> {
        None
    }
    fn supported(&self) -> bool {
        self.supported
    }
    fn show(&self, notification: Value) -> bool {
        self.shown.lock().unwrap_or_else(PoisonError::into_inner).push(notification);
        true
    }
    fn now(&self) -> i64 {
        self.now
    }
    fn time_zone(&self) -> Option<String> {
        Some("UTC".to_owned())
    }
}

/// What the JavaScript recorded of one notification, from what the Rust one carries.
fn seen(note: &Value) -> Value {
    let buttons = note.list("actions");
    let options = {
        let mut options = json!({});
        for key in ["title", "body", "silent"] {
            if note.has(key) {
                options[key] = note.at(key).clone();
            }
        }
        if !buttons.is_empty() {
            options["actions"] = Value::Array(buttons.iter().map(|button| json!({"type": button.at("type"), "text": button.at("text")})).collect());
        }
        options
    };
    let opens = note.at("opens");
    let clicked = if opens.has("chatId") {
        vec![json!({"open": opens.at("chatId"), "requestId": if opens.has("requestId") { opens.at("requestId").clone() } else { Value::Null }})]
    } else if opens.has("settings") {
        vec![json!({"settings": opens.at("settings")})]
    } else {
        Vec::new()
    };
    let pressed: Vec<Value> = [0, 1]
        .into_iter()
        .map(|index| match buttons.get(index).and_then(|button| button.text("action")) {
            Some("take") => json!([{"act": "take", "alert": note.at("alert")}, {"open": "c-act", "requestId": null}]),
            Some(other) => json!([{"act": other, "alert": note.at("alert")}]),
            None => json!([]),
        })
        .collect();
    json!({"options": options, "clicked": clicked, "buttons": pressed})
}

#[test]
fn the_notifier_shows_what_the_javascript_one_shows() {
    let cases = common::load("notifier");
    let mut notes = 0;
    for case in &cases {
        let input = case.at("input");
        let desk = Arc::new(Fixture {
            state: input.at("state").clone(),
            supported: input.yes("supported"),
            focused: input.yes("focused"),
            now: input.whole("now").unwrap_or(0),
            resolved: (!input.at("resolved").is_null()).then(|| routing(input.at("resolved"))),
            shown: Mutex::default(),
            asked: AtomicUsize::default(),
        });
        let notifier = Notifier::new(desk.clone());
        for (index, step) in input.list("steps").iter().enumerate() {
            desk.shown.lock().unwrap_or_else(PoisonError::into_inner).clear();
            let payload = step.at("payload");
            match step.text("name").unwrap_or_default() {
                "turn" => notifier.turn(payload.at("chat").clone(), payload.at("run").clone()),
                "request" => notifier.request(payload.clone()),
                "reminder" => notifier.reminder(payload.clone()),
                "mention" => notifier.mention(payload.clone()),
                name @ ("workflow.approval" | "workflow.notify") => notifier.workflow(name, payload),
                "goal.letter" => notifier.goal_letter(payload),
                other => panic!("unknown event {other}"),
            }
            assert!(desk.asked.swap(0, Ordering::Relaxed) <= 1, "all of the state was copied more than once for one event");
            let got: Vec<Value> = desk.shown.lock().unwrap_or_else(PoisonError::into_inner).iter().map(seen).collect();
            let expected = case.list("out")[index].at("notes");
            notes += got.len();
            assert!(
                common::same_json(expected, &Value::Array(got.clone())),
                "seed {}, step {index}\n  at {}\n  JavaScript: {expected}\n  Rust:       {}",
                case.at("seed"),
                common::first_difference(expected, &Value::Array(got.clone())),
                Value::Array(got)
            );
        }
    }
    assert!(notes > 100, "{notes} notes");
}
