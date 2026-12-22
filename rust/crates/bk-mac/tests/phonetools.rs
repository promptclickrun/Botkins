//! The tools a bot runs on a paired phone (ported from `desktop/test/phonetools.test.mjs`; the
//! Today-item mentions at its end belong to another part). The phone link is a stand-in: nothing
//! here pairs a phone, opens a socket or reads anyone's calendar.

mod common;

use std::sync::Arc;

use bk_base::{JsonMut, Value, json};
use bk_core::{BoxFuture, Tool};
use bk_mac::device::{CallOptions, DeviceLink};
use bk_mac::phone::listed_phone_tools;
use common::{World, world_with};
use parking_lot::Mutex;

const SIP_ON: &str = r#"{"version":"0.21.1","sip":"enabled","basic_features":true,"advanced_features":false}"#;

fn object(properties: Value) -> Value {
    json!({"type": "object", "properties": properties, "additionalProperties": false})
}

fn list() -> Vec<Value> {
    vec![
        json!({"name": "phone_calendar_events", "description": "Reads events.", "parameters": object(json!({"from": {"type": "string"}})), "readOnly": true, "source": "calendar"}),
        json!({"name": "phone_calendar_create", "description": "Adds an event.", "parameters": object(json!({"title": {"type": "string"}})), "readOnly": false, "source": "calendar"}),
    ]
}

type Answer = Arc<dyn Fn(&str, &Value, &CallOptions) -> BoxFuture<bk_base::Result<Value>> + Send + Sync>;

/// A phone link that offers a fixed list and records what it was asked.
struct Link {
    list: Vec<Value>,
    calls: Mutex<Vec<(String, Value, CallOptions)>>,
    answer: Answer,
}

impl DeviceLink for Link {
    fn tools(&self, _bot: Option<&str>, _person: &str) -> Vec<Value> {
        self.list.clone()
    }
    fn call(&self, name: &str, args: Value, options: CallOptions) -> BoxFuture<bk_base::Result<Value>> {
        self.calls.lock().push((name.to_owned(), args.clone(), options.clone()));
        (self.answer)(name, &args, &options)
    }
}

fn says(value: Value) -> Answer {
    Arc::new(move |_, _, _| {
        let value = value.clone();
        Box::pin(async move { Ok(value) })
    })
}

struct Rig {
    world: World,
    link: Arc<Link>,
}

fn rig_with(list: Vec<Value>, answer: Answer, shape: impl FnOnce(&mut bk_state::Chat, &mut bk_state::Run)) -> Rig {
    let link = Arc::new(Link { list, calls: Mutex::default(), answer });
    let made = link.clone();
    let world = world_with("{}", "darwin", &[], SIP_ON, move |options, chat, run| {
        let shared: Arc<dyn DeviceLink> = made;
        options.link = Arc::new(move || Some(shared.clone()));
        shape(chat, run);
    });
    Rig { world, link }
}

fn rig(shape: impl FnOnce(&mut bk_state::Chat, &mut bk_state::Run)) -> Rig {
    rig_with(list(), says(json!({"ok": true})), shape)
}

type Shape = Box<dyn FnOnce(&mut bk_state::Chat, &mut bk_state::Run)>;

fn named(tools: &[Tool]) -> Vec<String> {
    tools.iter().filter(|tool| tool.name.starts_with("phone_")).map(|tool| tool.name.clone()).collect()
}

impl Rig {
    fn names(&self) -> Vec<String> {
        named(&self.world.tools())
    }
}

#[test]
fn only_well_formed_phone_tools_are_taken_from_the_links_list_each_once() {
    let good = list()[0].clone();
    let with = |patch: Value| {
        let mut tool = good.as_object().cloned().unwrap_or_default();
        tool.extend(patch.as_object().cloned().unwrap_or_default());
        Value::Object(tool)
    };
    let kept = listed_phone_tools(&[
        good.clone(),
        good.clone(),
        with(json!({"name": "calendar_events"})),
        with(json!({"name": "phone_Calendar"})),
        with(json!({"name": format!("phone_{}", "a".repeat(45))})),
        with(json!({"name": "phone_x", "description": " "})),
        with(json!({"name": "phone_y", "parameters": "object"})),
        with(json!({"name": "phone_z", "parameters": {"type": "string"}})),
        Value::Null,
        json!("phone_events"),
    ]);
    assert_eq!(kept, [good]);
    assert!(listed_phone_tools(&[]).is_empty());
}

#[test]
fn a_tool_that_only_looks_runs_without_asking_and_one_that_changes_something_asks_first() {
    let rig = rig(|_, _| ());
    assert_eq!(rig.names(), ["phone_calendar_events", "phone_calendar_create"]);
    let events = rig.world.tool("phone_calendar_events");
    let create = rig.world.tool("phone_calendar_create");
    assert!(events.skip_permission, "switching the source to Read on the phone was the consent");
    assert!(!create.skip_permission, "adding or changing goes through the chat's approval");
    assert_eq!(events.description, "Reads events.");
    assert_eq!(events.parameters, list()[0]["parameters"]);
}

#[test]
fn a_tool_is_only_skipped_past_approval_when_the_link_itself_says_it_only_looks() {
    let mut odd = list();
    odd[0]["readOnly"] = json!("yes");
    odd[1]["name"] = json!("phone_calendar_update");
    odd[1].as_object_mut().map(|tool| tool.remove("readOnly"));
    let rig = rig_with(odd, says(json!({})), |_, _| ());
    for tool in rig.world.tools().iter().filter(|tool| tool.name.starts_with("phone_")) {
        assert!(!tool.skip_permission, "{}", tool.name);
    }
}

#[test]
fn a_turn_nobody_is_watching_gets_only_the_tools_that_look_and_routines_and_proactive_get_none() {
    for key in ["panelId", "taskId"] {
        let rig = rig(move |_, run| run.extra.put(key, "x"));
        assert_eq!(rig.names(), ["phone_calendar_events"], "{key}");
    }
    let helped = rig(|chat, _| chat.extra.put("helper", true));
    assert_eq!(helped.names(), ["phone_calendar_events"], "a teammate's help");
    let none: [Shape; 4] = [
        Box::new(|_, run| run.extra.put("scheduleId", "s")),
        Box::new(|_, run| run.extra.put("proactive", true)),
        Box::new(|_, run| run.extra.put("recovery", json!({"proactiveCheck": {"sweep": true}}))),
        Box::new(|chat, _| chat.schedules = Some(vec![json!({"id": "s", "routine": true})])),
    ];
    for shape in none {
        assert!(rig(shape).names().is_empty());
    }
}

#[tokio::test]
async fn a_call_goes_to_the_phone_with_the_bot_and_the_chat_and_its_answer_comes_back_as_text() {
    let answer: Answer = Arc::new(|name, _, _| {
        let said = if name == "phone_calendar_events" { json!({"events": [{"title": "Dentist"}]}) } else { json!("done") };
        Box::pin(async move { Ok(said) })
    });
    let rig = rig_with(list(), answer, |_, _| ());
    assert_eq!(rig.world.call("phone_calendar_events", json!({"from": "2026-01-01"})).await, Ok(json!({"events": [{"title": "Dentist"}]}).to_string()));
    assert_eq!(rig.world.call("phone_calendar_create", Value::Null).await, Ok("done".to_owned()), "text is passed on as it is");
    let calls = rig.link.calls.lock();
    let seen: Vec<(String, Value, Option<String>, Option<String>)> =
        calls.iter().map(|(name, args, options)| (name.clone(), args.clone(), options.bot_id.clone(), options.chat_id.clone())).collect();
    assert_eq!(
        seen,
        [
            ("phone_calendar_events".to_owned(), json!({"from": "2026-01-01"}), Some("pip".to_owned()), Some("chat".to_owned())),
            ("phone_calendar_create".to_owned(), json!({}), Some("pip".to_owned()), Some("chat".to_owned())),
        ]
    );
    assert!(calls[0].2.cancel.as_ref().is_some_and(|cancel| !cancel.is_cancelled()));
}

#[tokio::test]
async fn the_phones_own_words_for_a_refusal_reach_the_bot() {
    let answer: Answer = Arc::new(|_, _, _| Box::pin(async { Err(bk_base::Error::new("The phone didn't answer. It may be off.")) }));
    let rig = rig_with(list(), answer, |_, _| ());
    assert!(rig.world.call("phone_calendar_events", json!({})).await.expect_err("refused").contains("The phone didn't answer"));
}

#[tokio::test(start_paused = true)]
async fn stopping_the_turn_stops_a_call_that_is_waiting_on_the_phone() {
    let answer: Answer = Arc::new(|_, _, options| {
        let cancel = options.cancel.clone().unwrap_or_default();
        Box::pin(async move {
            cancel.cancelled().await;
            Err(bk_base::Error::new("Stopped."))
        })
    });
    let rig = rig_with(list(), answer, |_, _| ());
    let list = rig.world.tools();
    let waiting = rig.world.call_in(&list, "phone_calendar_events", json!({}));
    let stop = async {
        tokio::time::sleep(std::time::Duration::from_millis(200)).await;
        rig.world.turn.state().stopped = true;
    };
    let (waited, ()) = tokio::join!(waiting, stop);
    assert!(waited.expect_err("stopped").contains("Stopped"));
    assert!(rig.link.calls.lock()[0].2.cancel.as_ref().is_some_and(|cancel| cancel.is_cancelled()), "the phone's wait was cut short");
    assert!(
        rig.world.call_in(&list, "phone_calendar_events", json!({})).await.expect_err("over").contains("no longer active"),
        "and a turn that is over runs nothing"
    );
}

#[test]
fn no_link_a_link_that_is_locked_and_a_link_without_tools_all_give_no_tools() {
    let world = world_with("{}", "darwin", &[], SIP_ON, |_, _, _| ());
    assert!(named(&world.tools()).is_empty(), "no link");
    assert_eq!(world.mac.phone.summary(), json!({"tools": 0, "readOnly": 0}));
    let empty = rig_with(Vec::new(), says(json!({})), |_, _| ());
    assert!(empty.names().is_empty());
    assert_eq!(empty.world.mac.phone.summary(), json!({"tools": 0, "readOnly": 0}));
}

#[test]
fn the_phones_tools_are_among_a_turns_tools_and_never_in_routines_or_a_helping_teammates_writes() {
    let all = rig(|_, _| ());
    assert_eq!(all.names(), ["phone_calendar_events", "phone_calendar_create"]);
    assert_eq!(all.world.mac.phone.summary(), json!({"tools": 2, "readOnly": 1}));
    let helper = rig(|chat, _| chat.extra.put("helper", true));
    assert!(!helper.names().contains(&"phone_calendar_create".to_owned()));
}
